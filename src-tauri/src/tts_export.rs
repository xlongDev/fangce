//! Whole-book speech export: one MP3 per chapter plus a manifest.
//!
//! The synthesis loop lives here rather than in the renderer for two reasons:
//! the Edge socket and the reader's own `/audio/speech` endpoint are Rust-side
//! already, and a long book would otherwise push hundreds of audio clips over
//! IPC. The renderer only hands over a book id and a voice; chapter text comes
//! from the same `chapters` table the reader uses, so export and reading are
//! never working from two different copies of the book.
//!
//! Two independent layers make a second run cheap:
//!
//! * [`crate::tts_cache`] deduplicates every utterance, so re-exporting after a
//!   crash does not re-buy the sentences that were already synthesised.
//! * `manifest.json` records a fingerprint per chapter. A chapter whose MP3 is
//!   still there and whose fingerprint still matches is copied forward without
//!   touching the synthesizer at all.
//!
//! Nothing in here writes to the library database. Export is derived output.

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::path::Path;
use std::time::Duration;

use base64::Engine;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::document::IMAGE_PARAGRAPH_PREFIX;
use crate::error::{AppError, AppResult};
use crate::library::chapters::ChapterContent;
use crate::tts::{CUSTOM_VOICE_ID, EdgeClip};

/// Event carrying export progress. All fields are primitives so the payload
/// can cross the process boundary without a second translation.
pub const EXPORT_EVENT: &str = "tts://export-progress";

const FORMAT: &str = "fangce-audiobook";
const VERSION: u32 = 1;
const MANIFEST: &str = "manifest.json";
/// The Edge service caps one request at 1000 characters. Leave headroom for
/// SSML escaping and for voices that expand abbreviations.
const MAX_UTTERANCE: usize = 900;
/// Several consecutive sentences sharing one voice ride in a single request up
/// to the same character ceiling. Opening a fresh connection per sentence spent
/// most of a book's export time on TCP/TLS/WebSocket handshakes; the join
/// space is counted so the request stays within the cap.
const MAX_CHUNK_CHARS: usize = MAX_UTTERANCE;
/// Chunks synthesised at once across the whole book. A single turn is mostly
/// waiting on the service, so a bounded window overlaps handshake and
/// synthesis latency without turning the export into a burst the free endpoint
/// answers with 429.
/// ponytail: fixed 8-way window. A sustained 10-way real export drew a reset
/// storm (54 TCP resets in 3 minutes, 13 of them failing twice into 10s
/// cooldowns); 8-way drew 2 resets, both recovered by the immediate retry.
/// Drop to 6 if 8 starts resetting repeatedly too.
const MAX_IN_FLIGHT_CHUNKS: usize = 8;
/// A long batch makes the free Edge endpoint stall now and then. One timeout
/// must not throw away a whole book: retry each utterance like DeepRead does —
/// three attempts, 1s then 3s between them — and only fail when all are spent.
const SYNTH_ATTEMPTS: usize = 3;
const RETRY_BACKOFF: [Duration; SYNTH_ATTEMPTS - 1] =
    [Duration::from_secs(1), Duration::from_secs(3)];
/// A dropped socket or a 429 is the service asking for room, not a bad
/// sentence. Retrying it after 1s/3s only adds two more refusals to a window
/// that was already closed (a 2,600-sentence chapter hit exactly that).
const TRANSIENT_BACKOFF: [Duration; SYNTH_ATTEMPTS - 1] =
    [Duration::from_secs(10), Duration::from_secs(30)];

fn retry_wait(attempt: usize, transient: bool) -> Option<Duration> {
    if transient { TRANSIENT_BACKOFF.get(attempt) } else { RETRY_BACKOFF.get(attempt) }.copied()
}

#[derive(specta::Type, Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AudiobookExportProgress {
    pub book_id: String,
    pub request_id: String,
    pub done: usize,
    pub total: usize,
    pub chapter: usize,
    pub chapter_title: String,
    pub label: String,
    pub cancelled: bool,
}

/// Everything the export loop knows about the book, grouped so the function
/// stays under the linter's argument limit without an allow.
pub struct ExportJob {
    pub book_id: String,
    pub request_id: String,
    pub title: String,
    pub voice: String,
    pub voice_token: String,
    pub chapters: Vec<ChapterContent>,
}

/// An utterance the provider finished without audio. Kept in the summary so
/// the reader can see which sentences are missing instead of silently losing
/// them; the text is clipped so one long utterance cannot flood the IPC.
#[derive(specta::Type, Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SkippedUtterance {
    pub chapter: usize,
    /// 1-based, matching the position reported in a synthesis error.
    pub sentence: usize,
    pub text: String,
}

#[derive(specta::Type, Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AudiobookExportSummary {
    pub book_id: String,
    /// The directory that now holds the chapter MP3s and the manifest.
    pub path: String,
    pub chapters: usize,
    /// Bytes of the chapter MP3s actually on disk, summed from the manifest.
    /// No directory scan: resume/skip chapters are already counted there.
    pub bytes: u64,
    pub skipped: usize,
    /// Sentences the voice could not pronounce; the chapter MP3 has a gap there.
    pub skipped_sentences: Vec<SkippedUtterance>,
    /// Sentences read with an automatically chosen voice because the book is
    /// foreign-language and the selected voice does not cover that script.
    pub voice_switches: usize,
    pub cancelled: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    format: String,
    version: u32,
    book_id: String,
    book_title: String,
    voice: String,
    /// Identity of the sound, without secrets. For a custom voice the base URL,
    /// model and voice name are part of it; the API key is not.
    voice_token: String,
    chapters: Vec<ManifestChapter>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct ManifestChapter {
    index: usize,
    title: String,
    file: String,
    chars: usize,
    bytes: usize,
    fingerprint: String,
}

/// The directory a book exports into, derived from its title. A chosen parent
/// directory is never escaped: path separators and control characters are
/// replaced before the name is used.
pub fn safe_dir_name(title: &str) -> String {
    // A leading dot run (`.` / `..` and friends) is a path instruction to the
    // filesystem, not part of a book title. Drop it before cleaning the rest.
    let name = clean(title.trim().trim_start_matches('.'), 60);
    if name.is_empty() || name == "." || name == ".." { "有声书".to_string() } else { name }
}

fn clean(raw: &str, limit: usize) -> String {
    let mut out = String::new();
    let mut pending_separator = false;
    for ch in raw.trim().chars() {
        let separator = matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
            || ch.is_control()
            || ch.is_whitespace();
        if separator {
            if !out.is_empty() {
                pending_separator = true;
            }
            continue;
        }
        if pending_separator {
            out.push(' ');
            pending_separator = false;
        }
        if out.chars().count() >= limit {
            break;
        }
        out.push(ch);
    }
    out.trim().to_string()
}

fn chapter_file(index: usize, title: &str) -> String {
    let name = clean(title, 50);
    if name.is_empty() {
        format!("{:03}.mp3", index + 1)
    } else {
        format!("{:03} - {}.mp3", index + 1, name)
    }
}

fn feed(hasher: &mut Sha256, part: &str) {
    hasher.update((part.len() as u64).to_le_bytes());
    hasher.update(part.as_bytes());
}

struct PlannedChapter {
    chapter: ChapterContent,
    texts: Vec<String>,
    /// Voice ids actually handed to the synthesizer, one per utterance.
    voice_ids: Vec<String>,
    /// Identity of each voice, one per utterance: a custom voice hashes its
    /// endpoint/model/name here; the API key stays absent as in the cache.
    voice_tokens: Vec<String>,
    fingerprint: String,
}

/// Consecutive sentences sent in one synthesis request.
///
/// Sentences stay the unit of progress, cache fallback and error messages;
/// only the network round trip is shared. `first`/`count` index into the
/// chapter's sentence list.
struct Chunk {
    first: usize,
    count: usize,
    voice: String,
    chars: usize,
}

fn chunks(texts: &[String], voice_ids: &[String]) -> Vec<Chunk> {
    debug_assert_eq!(texts.len(), voice_ids.len());
    let mut out: Vec<Chunk> = Vec::new();
    for (index, (text, voice)) in texts.iter().zip(voice_ids).enumerate() {
        let len = text.chars().count();
        if let Some(last) = out.last_mut()
            && last.voice == *voice
            && last.chars + 1 + len <= MAX_CHUNK_CHARS
        {
            last.chars += 1 + len;
            last.count += 1;
            continue;
        }
        out.push(Chunk { first: index, count: 1, voice: voice.clone(), chars: len });
    }
    out
}

/// One hash per chapter over everything that changes the audio. The token is
/// per utterance because a foreign-language book can use several voices; the
/// key is absent on purpose, exactly as it is in the utterance cache.
///
/// Still hashed per sentence, not per chunk: chunking only changes how the
/// audio is fetched, so manifests written before chunking stay reusable.
fn fingerprint(voice_tokens: &[String], texts: &[String]) -> String {
    debug_assert_eq!(voice_tokens.len(), texts.len());
    let mut hasher = Sha256::new();
    feed(&mut hasher, "fangce-audiobook-chapter-v2");
    for (token, text) in voice_tokens.iter().zip(texts) {
        feed(&mut hasher, token);
        feed(&mut hasher, text);
    }
    hasher.finalize().iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Punctuation-only utterances have nothing to pronounce: Edge answers with
/// `turn.end` and zero audio frames, so no amount of retrying produces a clip.
/// DeepRead skips the same blocks before synthesis; the silence stays in the
/// finished book as the gap between two spoken sentences.
fn pronounceable(text: &str) -> bool {
    text.chars().any(char::is_alphanumeric)
}

/// Writing system of one character. Edge chooses pronunciation by voice locale,
/// so a Cyrillic sentence in a Chinese book is not "hard to read" — it asks a
/// voice that cannot pronounce Cyrillic at all.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum Script {
    Han,
    Kana,
    Japanese,
    Hangul,
    Korean,
    Cyrillic,
    Greek,
    Arabic,
    Hebrew,
    Devanagari,
    Thai,
    Latin,
    Other,
}

fn char_script(ch: char) -> Script {
    if matches!(ch, '\u{3040}'..='\u{30ff}' | '\u{31f0}'..='\u{31ff}') {
        Script::Kana
    } else if matches!(ch, '\u{1100}'..='\u{11ff}' | '\u{3130}'..='\u{318f}' | '\u{ac00}'..='\u{d7af}')
    {
        Script::Hangul
    } else if matches!(
        ch,
        '\u{0400}'..='\u{052f}' | '\u{2de0}'..='\u{2dff}' | '\u{a640}'..='\u{a69f}'
    ) {
        Script::Cyrillic
    } else if matches!(ch, '\u{0370}'..='\u{03ff}' | '\u{1f00}'..='\u{1fff}') {
        Script::Greek
    } else if matches!(
        ch,
        '\u{0590}'..='\u{05ff}' | '\u{fb1d}'..='\u{fb4f}'
    ) {
        Script::Hebrew
    } else if matches!(
        ch,
        '\u{0600}'..='\u{06ff}' | '\u{0750}'..='\u{077f}' | '\u{08a0}'..='\u{08ff}'
            | '\u{fb50}'..='\u{fdff}' | '\u{fe70}'..='\u{feff}'
    ) {
        Script::Arabic
    } else if matches!(ch, '\u{0900}'..='\u{097f}' | '\u{a8e0}'..='\u{a8ff}') {
        Script::Devanagari
    } else if matches!(ch, '\u{0e00}'..='\u{0e7f}') {
        Script::Thai
    } else if matches!(
        ch,
        '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}' | '\u{f900}'..='\u{faff}'
            | '\u{20000}'..='\u{2ffff}'
    ) {
        Script::Han
    } else if ch.is_ascii_alphabetic()
        || matches!(ch, '\u{00c0}'..='\u{024f}' | '\u{1e00}'..='\u{1eff}')
    {
        Script::Latin
    } else {
        Script::Other
    }
}

fn script_counts(text: &str) -> HashMap<Script, usize> {
    let mut counts = HashMap::new();
    for ch in text.chars().filter(|ch| ch.is_alphabetic()) {
        *counts.entry(char_script(ch)).or_insert(0) += 1;
    }
    counts
}

/// The book's dominant script, used as the tie-breaker for Han sentences: a
/// Japanese novel has plenty of kanji-only lines, a Chinese one should never
/// be read by a Japanese voice.
fn book_script(texts: &[String]) -> Option<Script> {
    let mut counts: HashMap<Script, usize> = HashMap::new();
    for text in texts {
        for (script, count) in script_counts(text) {
            *counts.entry(script).or_insert(0) += count;
        }
    }
    let best = counts.iter().max_by_key(|(_, count)| **count).map(|(script, _)| *script)?;
    let kana = counts.get(&Script::Kana).copied().unwrap_or(0);
    let han = counts.get(&Script::Han).copied().unwrap_or(0);
    if kana > 0 && (best == Script::Han || best == Script::Kana || kana * 2 >= han) {
        Some(Script::Japanese)
    } else if best == Script::Hangul {
        Some(Script::Korean)
    } else {
        Some(best)
    }
}

fn sentence_script(text: &str, book: Option<Script>) -> Script {
    let counts = script_counts(text);
    let total: usize = counts.values().sum();
    if total == 0 {
        return book.unwrap_or(Script::Other);
    }
    let count = |script| counts.get(&script).copied().unwrap_or(0);
    if book == Some(Script::Japanese) && count(Script::Han) + count(Script::Kana) > 0 {
        return Script::Japanese;
    }
    if book == Some(Script::Korean) && (count(Script::Hangul) + count(Script::Han)) * 2 >= total {
        return Script::Korean;
    }
    if count(Script::Kana) > 0 && (count(Script::Kana) + count(Script::Han)) * 2 >= total {
        return Script::Japanese;
    }
    // More than half of the letters decide the sentence. A mixed Latin +
    // Cyrillic bibliography stays with the selected voice when Latin wins.
    for script in [
        Script::Cyrillic,
        Script::Greek,
        Script::Arabic,
        Script::Hebrew,
        Script::Devanagari,
        Script::Thai,
        Script::Hangul,
        Script::Latin,
        Script::Han,
    ] {
        if count(script) * 2 >= total {
            return script;
        }
    }
    Script::Other
}

/// Stable Edge voices for the scripts a Chinese or English voice cannot say.
/// All ids were checked against the service's voice list; if one disappears
/// later, the normal retry/error path reports it instead of silently shipping
/// a chapter read by the wrong voice.
fn fallback_voice(script: Script) -> Option<&'static str> {
    match script {
        Script::Han => Some("zh-CN-YunjianNeural"),
        Script::Kana | Script::Japanese => Some("ja-JP-NanamiNeural"),
        Script::Hangul | Script::Korean => Some("ko-KR-SunHiNeural"),
        Script::Cyrillic => Some("ru-RU-SvetlanaNeural"),
        Script::Greek => Some("el-GR-AthinaNeural"),
        Script::Hebrew => Some("he-IL-HilaNeural"),
        Script::Arabic => Some("ar-SA-ZariyahNeural"),
        Script::Devanagari => Some("hi-IN-SwaraNeural"),
        Script::Thai => Some("th-TH-PremwadeeNeural"),
        Script::Latin => Some("en-US-AriaNeural"),
        Script::Other => None,
    }
}

fn voice_supports_script(voice: &str, script: Script) -> bool {
    if voice == CUSTOM_VOICE_ID {
        return true;
    }
    let locale = voice.split('-').next().unwrap_or("").to_ascii_lowercase();
    match script {
        Script::Han => matches!(locale.as_str(), "zh" | "ja" | "ko"),
        Script::Kana | Script::Japanese => locale == "ja",
        Script::Hangul | Script::Korean => locale == "ko",
        Script::Cyrillic => matches!(locale.as_str(), "ru" | "uk" | "be" | "kk" | "sr" | "bg"),
        Script::Greek => locale == "el",
        Script::Hebrew => locale == "he",
        Script::Arabic => locale.starts_with("ar"),
        Script::Devanagari => locale == "hi" || locale == "mr",
        Script::Thai => locale == "th",
        Script::Latin => matches!(
            locale.as_str(),
            "en" | "de"
                | "fr"
                | "es"
                | "it"
                | "pt"
                | "nl"
                | "pl"
                | "sv"
                | "da"
                | "no"
                | "fi"
                | "cs"
                | "ro"
                | "hu"
                | "tr"
                | "id"
                | "vi"
                | "sk"
                | "hr"
                | "sr"
                | "et"
                | "lv"
                | "lt"
        ),
        Script::Other => true,
    }
}

/// Only a whole foreign-language book gets automatic switching. A Chinese
/// novel with two Russian quotations keeps one voice and reports the gaps —
/// one line of another language is not a reason to change narrator mid-book.
fn should_switch_voices(voice: &str, book: Option<Script>) -> bool {
    if voice == CUSTOM_VOICE_ID {
        return false;
    }
    let Some(script) = book else { return false };
    match fallback_voice(script) {
        Some(fallback) => fallback != voice && !voice_supports_script(voice, script),
        None => false,
    }
}

fn utterance_voice(text: &str, primary: &str, book: Option<Script>, auto: bool) -> String {
    if !auto {
        return primary.to_string();
    }
    let script = sentence_script(text, book);
    let Some(fallback) = fallback_voice(script) else { return primary.to_string() };
    if fallback == primary || voice_supports_script(primary, script) {
        primary.to_string()
    } else {
        fallback.to_string()
    }
}

/// A skipped sentence is shown to the reader, not logged: keep enough of it to
/// identify the passage without shipping a 900-character utterance over IPC.
fn clip_text(text: &str, limit: usize) -> String {
    let mut out: String = text.chars().take(limit).collect();
    if text.chars().count() > limit {
        out.push('…');
    }
    out
}

fn accept_utterance(out: &mut Vec<String>, raw: &str) {
    let text = raw.trim();
    if text.is_empty() || !pronounceable(text) {
        return;
    }
    if text.chars().count() <= MAX_UTTERANCE {
        out.push(text.to_string());
        return;
    }
    // A sentence longer than one request is rare, but a run-on paragraph must
    // not turn into a 429. Cut on character boundaries, never byte offsets.
    let mut part = String::new();
    let mut count = 0;
    for ch in text.chars() {
        part.push(ch);
        count += 1;
        if count == MAX_UTTERANCE {
            out.push(std::mem::take(&mut part));
            count = 0;
        }
    }
    if !part.is_empty() {
        out.push(part);
    }
}

/// Splits stored paragraphs into the same kind of sentence-sized utterances
/// the reader speaks. Closing quotes stay with their sentence, and a newline
/// ends one even without punctuation so a heading is not glued to its body.
pub fn sentences(paragraphs: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for paragraph in paragraphs {
        // Images are stored as `￼<archive path>` markers so the reader can
        // fetch the bytes. There is nothing to say in a path; skipping it here
        // keeps every format's export from reading filenames aloud.
        if paragraph.starts_with(IMAGE_PARAGRAPH_PREFIX) {
            continue;
        }
        let mut current = String::new();
        let mut after_terminator = false;
        for ch in paragraph.chars() {
            if matches!(ch, '。' | '！' | '？' | '!' | '?' | '…') {
                current.push(ch);
                after_terminator = true;
            } else if after_terminator
                && matches!(ch, '”' | '’' | '"' | '\'' | '』' | '」' | '）' | ')')
            {
                current.push(ch);
            } else if ch == '\n' || after_terminator {
                accept_utterance(&mut out, &current);
                current.clear();
                after_terminator = false;
                if ch != '\n' {
                    current.push(ch);
                }
            } else {
                current.push(ch);
            }
        }
        accept_utterance(&mut out, &current);
    }
    out
}

/// Strips container tags so chapter MP3s can be concatenated into one stream
/// without a second ID3 header sitting in the middle. Edge returns raw MPEG
/// frames; an OpenAI-compatible service may wrap them in ID3v2/v1.
fn mp3_payload(bytes: &[u8]) -> &[u8] {
    let mut body = bytes;
    if body.len() >= 10 && &body[..3] == b"ID3" {
        let mut size = 0usize;
        for byte in &body[6..10] {
            size = (size << 7) | (byte & 0x7f) as usize;
        }
        // Bit 4 of the flags byte means an ID3v2 footer follows the tag.
        let footer = if body[5] & 0x10 != 0 { 10 } else { 0 };
        let total = 10 + size + footer;
        if total <= body.len() {
            body = &body[total..];
        }
    }
    if body.len() >= 128 && &body[body.len() - 128..body.len() - 125] == b"TAG" {
        body = &body[..body.len() - 128];
    }
    body
}

fn decode_payload(clip: &EdgeClip) -> AppResult<Vec<u8>> {
    let raw = base64::engine::general_purpose::STANDARD
        .decode(&clip.audio)
        .map_err(|err| AppError::Message(format!("音频解码失败：{err}")))?;
    Ok(mp3_payload(&raw).to_vec())
}

fn append_audio(out: &mut Vec<u8>, clip: &EdgeClip) -> AppResult<()> {
    out.extend_from_slice(&decode_payload(clip)?);
    Ok(())
}

/// Joins several clips into one, stripping each clip's container tags so no
/// ID3 header lands in the middle of the stream. Used to rebuild a chunk from
/// per-sentence cache entries the reader already paid for.
pub(crate) fn concat_clips(clips: &[EdgeClip]) -> AppResult<EdgeClip> {
    let mut audio = Vec::new();
    for clip in clips {
        audio.extend_from_slice(&decode_payload(clip)?);
    }
    Ok(EdgeClip {
        audio: base64::engine::general_purpose::STANDARD.encode(&audio),
        words: Vec::new(),
    })
}

fn write_atomic(path: &Path, bytes: &[u8]) -> AppResult<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let part = path.with_extension(format!("{}.part", Uuid::new_v4().simple()));
    std::fs::write(&part, bytes)?;
    if let Err(err) = std::fs::rename(&part, path) {
        let _ = std::fs::remove_file(&part);
        return Err(err.into());
    }
    Ok(())
}

fn write_manifest(dir: &Path, manifest: &Manifest) -> AppResult<()> {
    let bytes = serde_json::to_vec_pretty(manifest)?;
    write_atomic(&dir.join(MANIFEST), &bytes)
}

fn load_manifest(dir: &Path) -> Option<Manifest> {
    let bytes = std::fs::read(dir.join(MANIFEST)).ok()?;
    let manifest: Manifest = serde_json::from_slice(&bytes).ok()?;
    (manifest.format == FORMAT && manifest.version == VERSION).then_some(manifest)
}

/// Outcome of one request after the export's retry policy is spent.
enum Synthesis {
    Clip(EdgeClip),
    /// A clean `turn.end` with zero audio frames: deterministic for this
    /// text+voice pair, so it is reported as a skip instead of retried.
    Empty,
    /// Cancelled during a backoff wait; nothing more is requested.
    Stopped,
    Failed(AppError),
}

async fn attempt<F, Fut, C>(
    synthesize: &F,
    sentences: &[String],
    voice: &str,
    cancelled: &C,
) -> Synthesis
where
    F: Fn(&[String], &str) -> Fut,
    Fut: Future<Output = AppResult<EdgeClip>>,
    C: Fn() -> bool,
{
    let mut last_error = None;
    for attempt in 0..SYNTH_ATTEMPTS {
        match synthesize(sentences, voice).await {
            Ok(clip) => return Synthesis::Clip(clip),
            Err(err) => {
                if matches!(err, AppError::EmptyAudio(_)) {
                    return Synthesis::Empty;
                }
                let wait = retry_wait(attempt, err.is_transient());
                last_error = Some(err);
                if let Some(wait) = wait {
                    // Cancellation is honoured in the backoff too: a
                    // cooling-down retry must not add a dead wait after the
                    // reader already pressed stop.
                    if cancelled() {
                        return Synthesis::Stopped;
                    }
                    tokio::time::sleep(wait).await;
                    if cancelled() {
                        return Synthesis::Stopped;
                    }
                }
            }
        }
    }
    Synthesis::Failed(last_error.expect("a failed attempt always records its error"))
}

/// Outcome of one chunk task. `Split` carries one entry per sentence after a
/// silent chunk was re-asked sentence by sentence; `None` is an unpronounceable
/// sentence whose gap is kept.
enum ChunkOutcome {
    Clip(EdgeClip),
    Split(Vec<Option<EdgeClip>>),
    Stopped,
    Failed { sentence: usize, error: AppError },
}

async fn synthesize_chunk<F, Fut, C>(
    synthesize: &F,
    texts: &[String],
    voice_ids: &[String],
    chunk: &Chunk,
    cancelled: &C,
) -> ChunkOutcome
where
    F: Fn(&[String], &str) -> Fut,
    Fut: Future<Output = AppResult<EdgeClip>>,
    C: Fn() -> bool,
{
    let range = chunk.first..chunk.first + chunk.count;
    match attempt(synthesize, &texts[range.clone()], &chunk.voice, cancelled).await {
        Synthesis::Clip(clip) => ChunkOutcome::Clip(clip),
        Synthesis::Stopped => ChunkOutcome::Stopped,
        Synthesis::Failed(error) => ChunkOutcome::Failed { sentence: chunk.first, error },
        // A single sentence that comes back silent is deterministic: report it
        // and leave the gap. A whole silent chunk is split back into single
        // sentences so one unpronounceable line does not drop the readable
        // neighbours riding with it.
        Synthesis::Empty if chunk.count == 1 => ChunkOutcome::Split(vec![None]),
        Synthesis::Empty => {
            let mut sentences = Vec::with_capacity(chunk.count);
            for sentence in range {
                if cancelled() {
                    return ChunkOutcome::Stopped;
                }
                let single = std::slice::from_ref(&texts[sentence]);
                match attempt(synthesize, single, &voice_ids[sentence], cancelled).await {
                    Synthesis::Clip(clip) => sentences.push(Some(clip)),
                    Synthesis::Empty => sentences.push(None),
                    Synthesis::Stopped => return ChunkOutcome::Stopped,
                    Synthesis::Failed(error) => {
                        return ChunkOutcome::Failed { sentence, error };
                    }
                }
            }
            ChunkOutcome::Split(sentences)
        }
    }
}

/// Records a chapter reused from the previous manifest: same manifest entry,
/// no synthesis. Returns the index and title the caller reports progress with.
fn record_cached(
    part: &PlannedChapter,
    entry: &ManifestChapter,
    manifest: &mut Manifest,
    voice: &str,
    skipped: &mut usize,
    voice_switches: &mut usize,
    done: &mut usize,
) -> (usize, String) {
    let index = part.chapter.idx;
    manifest.chapters.push(entry.clone());
    *skipped += 1;
    *voice_switches += part.voice_ids.iter().filter(|id| id.as_str() != voice).count();
    *done += part.texts.len();
    (index, part.chapter.title.clone())
}

/// Runs the whole export against one prepared set of chapters.
///
/// `synthesize` receives the sentences of one request (one chunk, or a single
/// sentence when a silent chunk is split back up) and the voice for them; the
/// two callbacks are injected so the resume and cancel rules can be tested
/// without a network connection or an AppHandle.
pub async fn export_book<F, Fut, P, C>(
    dir: &Path,
    job: ExportJob,
    synthesize: F,
    progress: P,
    cancelled: C,
) -> AppResult<AudiobookExportSummary>
where
    F: Fn(&[String], &str) -> Fut + Send,
    Fut: Future<Output = AppResult<EdgeClip>> + Send,
    P: Fn(AudiobookExportProgress) + Send,
    C: Fn() -> bool + Send,
{
    let ExportJob { book_id, request_id, title, voice, voice_token, chapters } = job;
    let mut planned: Vec<PlannedChapter> = chapters
        .into_iter()
        .filter_map(|chapter| {
            let texts = sentences(&chapter.paragraphs);
            if texts.is_empty() {
                return None;
            }
            Some(PlannedChapter {
                chapter,
                texts,
                voice_ids: Vec::new(),
                voice_tokens: Vec::new(),
                fingerprint: String::new(),
            })
        })
        .collect();
    let all_texts: Vec<String> =
        planned.iter().flat_map(|part| part.texts.iter().cloned()).collect();
    let book = book_script(&all_texts);
    let auto = should_switch_voices(&voice, book);
    for part in &mut planned {
        for text in &part.texts {
            let id = utterance_voice(text, &voice, book, auto);
            let token = if id == voice { voice_token.clone() } else { id.clone() };
            part.voice_ids.push(id);
            part.voice_tokens.push(token);
        }
        part.fingerprint = fingerprint(&part.voice_tokens, &part.texts);
    }
    let total: usize = planned.iter().map(|part| part.texts.len()).sum();
    if total == 0 {
        return Err(AppError::Message("这本书没有可朗读的文字".into()));
    }

    std::fs::create_dir_all(dir)?;
    let previous = load_manifest(dir).filter(|old| {
        old.book_id == book_id && old.voice_token == voice_token && old.book_title == title
    });
    let reusable: HashMap<usize, ManifestChapter> = previous
        .map(|old| {
            old.chapters
                .into_iter()
                .filter(|entry| dir.join(&entry.file).metadata().is_ok_and(|meta| meta.len() > 0))
                .map(|entry| (entry.index, entry))
                .collect()
        })
        .unwrap_or_default();

    let mut manifest = Manifest {
        format: FORMAT.to_string(),
        version: VERSION,
        book_id: book_id.to_string(),
        book_title: title.to_string(),
        voice: voice.to_string(),
        voice_token: voice_token.to_string(),
        chapters: Vec::new(),
    };
    let mut done = 0usize;
    // Chapters reused from the previous manifest, not individual sentences.
    let mut skipped = 0usize;
    let mut skipped_sentences: Vec<SkippedUtterance> = Vec::new();
    let mut voice_switches = 0usize;
    let mut stopped = false;
    let emit = |done: usize, chapter: usize, chapter_title: &str, label: &str, cancelled: bool| {
        progress(AudiobookExportProgress {
            book_id: book_id.to_string(),
            request_id: request_id.to_string(),
            done,
            total,
            chapter,
            chapter_title: chapter_title.to_string(),
            label: label.to_string(),
            cancelled,
        });
    };

    // Flatten every non-cached chapter into one ordered stream of chunks: a
    // bounded window can then keep all its slots busy across chapter
    // boundaries. With a stream per chapter, a 19-chapter book (5.7 chunks
    // each) drained the window at every chapter end and ran at an effective
    // 2.2-way instead of 3-way.
    let is_cached: Vec<bool> = planned
        .iter()
        .map(|part| {
            reusable
                .get(&part.chapter.idx)
                .is_some_and(|entry| entry.fingerprint == part.fingerprint)
        })
        .collect();
    let mut work: Vec<(usize, Chunk)> = Vec::new();
    for (position, part) in planned.iter().enumerate() {
        if is_cached[position] {
            continue;
        }
        for chunk in chunks(&part.texts, &part.voice_ids) {
            work.push((position, chunk));
        }
    }

    let mut audio: Vec<u8> = Vec::new();
    let mut chapter_skips = 0usize;
    // Every chapter before `cursor` is fully processed (cached or committed).
    let mut cursor = 0usize;
    // `buffer_unordered` keeps every slot busy on a live request: `buffered`
    // held a finished chunk's slot until all earlier chunks finished too
    // (head-of-line blocking), which a live trace showed leaving 21% of an
    // 8-way window idle. Results are re-sequenced below so audio, progress,
    // chapter writes and errors still follow reading order. Breaking on stop
    // drops whatever is still in flight.
    let mut stream = futures_util::stream::iter(work.into_iter().enumerate())
        .map(|(ordinal, (position, chunk))| {
            let planned = &planned;
            let synthesize = &synthesize;
            let cancelled = &cancelled;
            async move {
                let part = &planned[position];
                let outcome =
                    synthesize_chunk(synthesize, &part.texts, &part.voice_ids, &chunk, cancelled)
                        .await;
                (ordinal, position, chunk, outcome)
            }
        })
        .buffer_unordered(MAX_IN_FLIGHT_CHUNKS);
    let mut pending: BTreeMap<usize, (usize, Chunk, ChunkOutcome)> = BTreeMap::new();
    let mut next_ordinal = 0usize;

    'chunks: loop {
        // 整章跳过也要看暂停标志：全缓存的书一秒跑完，句边界一次都不经过，
        // 不然读者点了暂停却拿到「导出完成」。
        if cancelled() {
            stopped = true;
            break;
        }
        let Some((ordinal, position, chunk, outcome)) = stream.next().await else { break };
        pending.insert(ordinal, (position, chunk, outcome));
        while let Some((position, chunk, outcome)) = pending.remove(&next_ordinal) {
            next_ordinal += 1;
            // Cached chapters have no chunks to wait for: record them as soon as
            // the reading order reaches them.
            while cursor < position {
                let part = &planned[cursor];
                let entry = reusable
                    .get(&part.chapter.idx)
                    .expect("a skipped chapter always has its manifest entry");
                let (index, title) = record_cached(
                    part,
                    entry,
                    &mut manifest,
                    &voice,
                    &mut skipped,
                    &mut voice_switches,
                    &mut done,
                );
                emit(done, index, &title, "已导出，跳过", false);
                cursor += 1;
            }
            let part = &planned[position];
            let index = part.chapter.idx;
            if chunk.voice != voice {
                voice_switches += chunk.count;
            }
            match outcome {
                ChunkOutcome::Clip(clip) => {
                    append_audio(&mut audio, &clip)?;
                    done += chunk.count;
                    emit(done, index, &part.chapter.title, "正在合成", false);
                }
                ChunkOutcome::Stopped => {
                    stopped = true;
                    break 'chunks;
                }
                ChunkOutcome::Failed { sentence, error } => {
                    // Keep the provider's own message ("Edge 语音请求超时…")
                    // and say where it happened, so a retry-exhausted run is
                    // actionable rather than just "something went wrong".
                    return Err(AppError::Message(format!(
                        "第 {} 章第 {} 句合成失败：{}",
                        index + 1,
                        sentence + 1,
                        error
                    )));
                }
                ChunkOutcome::Split(sentences) => {
                    for (offset, sentence) in sentences.into_iter().enumerate() {
                        let at = chunk.first + offset;
                        match sentence {
                            Some(clip) => {
                                append_audio(&mut audio, &clip)?;
                                done += 1;
                                emit(done, index, &part.chapter.title, "正在合成", false);
                            }
                            None => {
                                skipped_sentences.push(SkippedUtterance {
                                    chapter: index + 1,
                                    sentence: at + 1,
                                    text: clip_text(&part.texts[at], 120),
                                });
                                chapter_skips += 1;
                                done += 1;
                                emit(done, index, &part.chapter.title, "跳过无法朗读的句子", false);
                            }
                        }
                    }
                }
            }
            // 最后一句合成完才按暂停：句边界已经过了，写盘前再看一次，
            // 否则这一章写完就正常收尾，暂停同样被吞掉。
            if cancelled() {
                stopped = true;
                break 'chunks;
            }
            // Only the last chunk of a chapter validates and writes it.
            if chunk.first + chunk.count < part.texts.len() {
                continue;
            }
            // A couple of foreign quotes are a gap in an otherwise good chapter;
            // a chapter that is mostly unpronounceable is a wrong voice. Fail it
            // instead of shipping a near-empty MP3 that looks like a successful one.
            if chapter_skips * 2 >= part.texts.len() {
                return Err(AppError::Message(format!(
                    "第 {} 章有 {}/{} 句无法用当前音色朗读，请切换音色后重新导出",
                    index + 1,
                    chapter_skips,
                    part.texts.len()
                )));
            }
            let file = chapter_file(index, &part.chapter.title);
            write_atomic(&dir.join(&file), &audio)?;
            manifest.chapters.push(ManifestChapter {
                index,
                title: part.chapter.title.clone(),
                file,
                chars: part.texts.iter().map(|text| text.chars().count()).sum(),
                bytes: audio.len(),
                fingerprint: part.fingerprint.clone(),
            });
            // A manifest written per chapter is what makes a crash resumable:
            // an unfinished chapter is simply absent from it and will be redone.
            write_manifest(dir, &manifest)?;
            audio.clear();
            chapter_skips = 0;
            cursor = position + 1;
        }
    }
    // Trailing cached chapters have no chunk to carry them into the loop.
    if !stopped {
        while cursor < planned.len() {
            let part = &planned[cursor];
            let entry = reusable
                .get(&part.chapter.idx)
                .expect("a skipped chapter always has its manifest entry");
            let (index, title) = record_cached(
                part,
                entry,
                &mut manifest,
                &voice,
                &mut skipped,
                &mut voice_switches,
                &mut done,
            );
            emit(done, index, &title, "已导出，跳过", false);
            cursor += 1;
        }
    }

    write_manifest(dir, &manifest)?;
    let chapters = manifest.chapters.len();
    if stopped {
        emit(done, 0, "", "已停止，下次继续会跳过已完成章节", true);
    } else {
        emit(total, 0, "", "导出完成", false);
    }
    Ok(AudiobookExportSummary {
        book_id: book_id.to_string(),
        path: dir.to_string_lossy().into_owned(),
        chapters,
        bytes: manifest.chapters.iter().map(|entry| entry.bytes as u64).sum(),
        skipped,
        skipped_sentences,
        voice_switches,
        cancelled: stopped,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tts::EdgeWord;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    fn clip() -> EdgeClip {
        EdgeClip {
            audio: base64::engine::general_purpose::STANDARD.encode(b"audio"),
            words: vec![EdgeWord { at: 0.0, text: "a".into() }],
        }
    }

    fn chapter(index: usize, paragraphs: &[&str]) -> ChapterContent {
        ChapterContent {
            idx: index,
            title: format!("第{index}章"),
            paragraphs: paragraphs.iter().map(|text| text.to_string()).collect(),
            styles: Vec::new(),
        }
    }

    fn job(request_id: &str, chapters: Vec<ChapterContent>) -> ExportJob {
        ExportJob {
            book_id: "b".into(),
            request_id: request_id.into(),
            title: "书".into(),
            voice: "zh-CN-YunjianNeural".into(),
            voice_token: "zh-CN-YunjianNeural".into(),
            chapters,
        }
    }

    fn tokens(voice: &str, texts: &[String]) -> Vec<String> {
        vec![voice.to_string(); texts.len()]
    }

    #[test]
    fn a_dropped_socket_cools_down_longer_than_an_ordinary_failure() {
        assert_eq!(retry_wait(0, false), Some(Duration::from_secs(1)));
        assert_eq!(retry_wait(1, false), Some(Duration::from_secs(3)));
        assert_eq!(retry_wait(2, false), None);
        assert_eq!(retry_wait(0, true), Some(Duration::from_secs(10)));
        assert_eq!(retry_wait(1, true), Some(Duration::from_secs(30)));
        assert_eq!(retry_wait(2, true), None);
        assert!(AppError::Transient("连接中断".into()).is_transient());
    }

    #[test]
    fn a_transient_timeout_retries_and_finishes_the_chapter() {
        let dir = std::env::temp_dir().join(format!("fangce-export-{}", Uuid::new_v4().simple()));
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let result = tauri::async_runtime::block_on(export_book(
            &dir,
            job("r1", vec![chapter(0, &["一句。"])]),
            move |_sentences: &[String], _voice: &str| {
                let attempt = seen.fetch_add(1, Ordering::SeqCst);
                async move {
                    if attempt + 1 < SYNTH_ATTEMPTS {
                        Err(AppError::Message("Edge 语音请求超时，请检查网络后重试".into()))
                    } else {
                        Ok(clip())
                    }
                }
            },
            |_| {},
            || false,
        ))
        .expect("export");
        assert_eq!(calls.load(Ordering::SeqCst), SYNTH_ATTEMPTS);
        assert_eq!(result.chapters, 1);
        assert!(dir.join(chapter_file(0, "第0章")).exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn retry_exhaustion_names_the_sentence_and_commits_no_chapter() {
        let dir = std::env::temp_dir().join(format!("fangce-export-{}", Uuid::new_v4().simple()));
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let err = tauri::async_runtime::block_on(export_book(
            &dir,
            job("r1", vec![chapter(2, &["一句。", "二句。"])]),
            move |_sentences: &[String], _voice: &str| {
                seen.fetch_add(1, Ordering::SeqCst);
                async {
                    Err(AppError::Message("Edge 语音请求超时，请检查网络后重试".into()))
                }
            },
            |_| {},
            || false,
        ))
        .expect_err("export must fail after its last attempt");
        assert_eq!(calls.load(Ordering::SeqCst), SYNTH_ATTEMPTS);
        assert!(err.to_string().contains("第 3 章第 1 句"));
        assert!(err.to_string().contains("Edge 语音请求超时"));
        assert!(!dir.join(MANIFEST).exists(), "半章不进 manifest");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_unpronounceable_sentence_is_skipped_and_reported() {
        let dir = std::env::temp_dir().join(format!("fangce-export-{}", Uuid::new_v4().simple()));
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let result = tauri::async_runtime::block_on(export_book(
            &dir,
            job("r1", vec![chapter(0, &["一句。二句。三句。"])]),
            move |sentences: &[String], _voice: &str| {
                seen.fetch_add(1, Ordering::SeqCst);
                // A mixed chunk would normally still speak its readable lines;
                // returning empty here drives the split-back-up fallback.
                let unusable = sentences.iter().any(|text| text == "二句。");
                async move {
                    if unusable {
                        Err(AppError::EmptyAudio("该句没有音频".into()))
                    } else {
                        Ok(clip())
                    }
                }
            },
            |_| {},
            || false,
        ))
        .expect("one bad sentence must not fail the chapter");
        // Chunk attempt + three sentence attempts; no retry for EmptyAudio.
        assert_eq!(calls.load(Ordering::SeqCst), 4);
        assert_eq!(result.chapters, 1);
        assert_eq!(result.skipped_sentences.len(), 1);
        assert_eq!(result.skipped_sentences[0].chapter, 1);
        assert_eq!(result.skipped_sentences[0].sentence, 2);
        assert_eq!(result.skipped_sentences[0].text, "二句。");
        assert!(dir.join(chapter_file(0, "第0章")).exists());
        assert!(dir.join(MANIFEST).exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_mostly_unpronounceable_chapter_fails_instead_of_shipping_silence() {
        let dir = std::env::temp_dir().join(format!("fangce-export-{}", Uuid::new_v4().simple()));
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let err = tauri::async_runtime::block_on(export_book(
            &dir,
            job("r1", vec![chapter(0, &["С.О.。Предъявленными。"])]),
            move |_sentences: &[String], _voice: &str| {
                seen.fetch_add(1, Ordering::SeqCst);
                async { Err(AppError::EmptyAudio("该句没有音频".into())) }
            },
            |_| {},
            || false,
        ))
        .expect_err("a near-empty chapter must not look like a successful export");
        // One chunk attempt, then two sentence attempts after the empty chunk.
        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert!(err.to_string().contains("2/2 句"));
        assert!(err.to_string().contains("请切换音色"));
        assert!(!dir.join(MANIFEST).exists(), "失败的章节不进 manifest");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn sentences_keep_closers_and_never_exceed_one_request() {
        let texts = sentences(&[
            "他说：“你好。”然后走了。真的吗！".to_string(),
            "无标点的一整段".to_string(),
            format!("{IMAGE_PARAGRAPH_PREFIX}images/cover.jpg"),
            "长".repeat(MAX_UTTERANCE + 20),
        ]);
        assert!(texts.contains(&"他说：“你好。”".to_string()));
        assert!(texts.contains(&"然后走了。".to_string()));
        assert!(texts.contains(&"真的吗！".to_string()));
        assert!(texts.contains(&"无标点的一整段".to_string()));
        assert!(texts.iter().all(|text| !text.is_empty()));
        assert!(texts.iter().all(|text| !text.contains("images/cover.jpg")));
        assert!(texts.iter().all(|text| text.chars().count() <= MAX_UTTERANCE));
    }

    #[test]
    fn punctuation_only_sentences_are_never_sent_to_edge() {
        // Real case: 《看见》has a bare `……` between two spoken lines; Edge
        // ends the turn with no audio, which no retry can turn into a clip.
        let texts = sentences(&["……".into(), "他说：“你好。”".into(), "——！？".into()]);
        assert_eq!(texts, vec!["他说：“你好。”"]);
    }

    #[test]
    fn export_names_never_escape_the_chosen_directory() {
        assert_eq!(safe_dir_name("../秘密:书/"), "秘密 书");
        assert_eq!(safe_dir_name("   "), "有声书");
        assert_eq!(chapter_file(0, "前言"), "001 - 前言.mp3");
    }

    #[test]
    fn mp3_payload_drops_container_tags() {
        let audio = vec![b'M'; 200];
        let mut bytes = Vec::new();
        // An empty ID3v2 tag: the size field covers the tag body, not the
        // 10-byte header, so zero means the audio starts right after it.
        bytes.extend_from_slice(b"ID3\x04\x00\x00\x00\x00\x00\x00");
        bytes.extend_from_slice(&audio);
        bytes.extend_from_slice(b"TAG");
        bytes.extend_from_slice(&[0; 125]);
        assert_eq!(mp3_payload(&bytes), audio);
    }

    #[test]
    fn a_matching_chapter_is_reused_and_a_changed_one_is_redone() {
        let dir = std::env::temp_dir().join(format!("fangce-export-{}", Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).expect("dir");
        let old = chapter(0, &["旧句。"]);
        let old_texts = sentences(&old.paragraphs);
        let old_finger = fingerprint(&tokens("zh-CN-YunjianNeural", &old_texts), &old_texts);
        let old_file = chapter_file(0, &old.title);
        std::fs::write(dir.join(&old_file), b"mp3").expect("old mp3");
        let manifest = Manifest {
            format: FORMAT.to_string(),
            version: VERSION,
            book_id: "b".into(),
            book_title: "书".into(),
            voice: "zh-CN-YunjianNeural".into(),
            voice_token: "zh-CN-YunjianNeural".into(),
            chapters: vec![ManifestChapter {
                index: 0,
                title: old.title.clone(),
                file: old_file,
                chars: 2,
                bytes: 3,
                fingerprint: old_finger,
            }],
        };
        std::fs::write(dir.join(MANIFEST), serde_json::to_vec(&manifest).expect("json"))
            .expect("manifest");

        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let synthesize = move |_sentences: &[String], _voice: &str| {
            seen.fetch_add(1, Ordering::SeqCst);
            async { Ok(clip()) }
        };
        let result = tauri::async_runtime::block_on(export_book(
            &dir,
            job("r1", vec![old, chapter(1, &["新句。"])]),
            synthesize,
            |_| {},
            || false,
        ))
        .expect("export");
        assert_eq!(calls.load(Ordering::SeqCst), 1, "第一章必须整章跳过");
        assert_eq!(result.skipped, 1);
        assert_eq!(result.chapters, 2);
        assert!(!result.cancelled);

        let saved: Manifest =
            serde_json::from_slice(&std::fs::read(dir.join(MANIFEST)).expect("saved manifest"))
                .expect("parse");
        assert_eq!(saved.chapters.len(), 2);
        assert_eq!(
            result.bytes,
            saved.chapters.iter().map(|entry| entry.bytes as u64).sum::<u64>()
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn cancellation_stops_before_the_next_sentence() {
        let dir = std::env::temp_dir().join(format!("fangce-export-{}", Uuid::new_v4().simple()));
        let calls = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let seen = calls.clone();
        let flag = stop.clone();
        let synthesize = move |_sentences: &[String], _voice: &str| {
            seen.fetch_add(1, Ordering::SeqCst);
            flag.store(true, Ordering::Relaxed);
            async { Ok(clip()) }
        };
        let result = tauri::async_runtime::block_on(export_book(
            &dir,
            job("r1", vec![chapter(0, &["一句。", "二句。", "三句。"])]),
            synthesize,
            |_| {},
            || stop.load(Ordering::Relaxed),
        ))
        .expect("export");
        // The flag is checked between requests, so the in-flight chunk finishes
        // but nothing after it is requested.
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(result.cancelled);
        assert_eq!(result.chapters, 0, "半章不写进 manifest，下次才会重做");

        // A pre-cancelled run synthesises nothing at all.
        let calls2 = Arc::new(AtomicUsize::new(0));
        let seen2 = calls2.clone();
        let result2 = tauri::async_runtime::block_on(export_book(
            &dir,
            job("r2", vec![chapter(0, &["一句。", "二句。"])]),
            move |_sentences: &[String], _voice: &str| {
                seen2.fetch_add(1, Ordering::SeqCst);
                async { Ok(clip()) }
            },
            |_| {},
            || true,
        ))
        .expect("export");
        assert_eq!(calls2.load(Ordering::SeqCst), 0);
        assert!(result2.cancelled);
        assert_eq!(result2.chapters, 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn cancellation_stops_before_a_cached_chapter_is_reused() {
        let dir = std::env::temp_dir().join(format!("fangce-export-{}", Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).expect("dir");
        let old = chapter(0, &["旧句。"]);
        let old_texts = sentences(&old.paragraphs);
        let file = chapter_file(0, &old.title);
        std::fs::write(dir.join(&file), b"mp3").expect("old mp3");
        let manifest = Manifest {
            format: FORMAT.to_string(),
            version: VERSION,
            book_id: "b".into(),
            book_title: "书".into(),
            voice: "zh-CN-YunjianNeural".into(),
            voice_token: "zh-CN-YunjianNeural".into(),
            chapters: vec![ManifestChapter {
                index: 0,
                title: old.title.clone(),
                file,
                chars: 2,
                bytes: 3,
                fingerprint: fingerprint(&tokens("zh-CN-YunjianNeural", &old_texts), &old_texts),
            }],
        };
        std::fs::write(dir.join(MANIFEST), serde_json::to_vec(&manifest).expect("json"))
            .expect("manifest");

        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let result = tauri::async_runtime::block_on(export_book(
            &dir,
            job("r1", vec![old]),
            move |_sentences: &[String], _voice: &str| {
                seen.fetch_add(1, Ordering::SeqCst);
                async { Ok(clip()) }
            },
            |_| {},
            || true,
        ))
        .expect("export");
        // 全缓存的章节没有句边界；跳过分支仍须认暂停，否则读者看到「导出完成」。
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert_eq!(result.skipped, 0);
        assert!(result.cancelled);
        assert_eq!(result.chapters, 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_foreign_book_uses_one_voice_per_script() {
        let primary = "zh-CN-YunjianNeural";
        let russian = vec![
            "С предъявленными мне обвинениями не согласен.".to_string(),
            "永别了！".to_string(),
            "Hello.".to_string(),
        ];
        let book = book_script(&russian);
        assert_eq!(book, Some(Script::Cyrillic));
        assert!(should_switch_voices(primary, book));
        assert_eq!(utterance_voice(&russian[0], primary, book, true), "ru-RU-SvetlanaNeural");
        assert_eq!(utterance_voice(&russian[1], primary, book, true), primary);
        assert_eq!(utterance_voice(&russian[2], primary, book, true), "en-US-AriaNeural");

        let chinese = vec![
            "他说：“你好。”".to_string(),
            "С.О.".to_string(),
            "还有一句很长的中文正文".to_string(),
        ];
        let book = book_script(&chinese);
        assert_eq!(book, Some(Script::Han));
        assert!(!should_switch_voices(primary, book));
        assert_eq!(utterance_voice(&chinese[1], primary, book, false), primary);

        let japanese = vec!["これは日本語の小説です。".to_string(), "漢字だけの行".to_string()];
        assert_eq!(book_script(&japanese), Some(Script::Japanese));
        assert!(!should_switch_voices("custom", Some(Script::Cyrillic)));
    }

    #[test]
    fn a_foreign_book_synthesises_each_sentence_with_its_own_voice() {
        let dir = std::env::temp_dir().join(format!("fangce-export-{}", Uuid::new_v4().simple()));
        let voices = Arc::new(Mutex::new(Vec::new()));
        let seen = voices.clone();
        // Two scripts force two voices; a chunk never mixes voices.
        let mut foreign = job("r1", vec![chapter(0, &["С.О.。Hello."])]);
        foreign.voice = "zh-CN-YunjianNeural".into();
        foreign.voice_token = foreign.voice.clone();
        let result = tauri::async_runtime::block_on(export_book(
            &dir,
            foreign,
            move |_sentences: &[String], voice: &str| {
                seen.lock().expect("voice log").push(voice.to_string());
                async { Ok(clip()) }
            },
            |_| {},
            || false,
        ))
        .expect("a Russian book must not fail just because the chosen voice is Chinese");
        assert_eq!(
            voices.lock().expect("voice log").as_slice(),
            ["ru-RU-SvetlanaNeural", "en-US-AriaNeural"]
        );
        assert_eq!(result.voice_switches, 2);
        assert!(result.skipped_sentences.is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn chunks_stop_at_the_character_ceiling_and_voice_changes() {
        let long = "长".repeat(400);
        let texts = vec![long.clone(), long.clone(), long];
        let same = vec!["v".to_string(); 3];
        let packed = chunks(&texts, &same);
        assert_eq!(packed.len(), 2, "400 + 1 + 400 能装进一次请求，第三句超限");
        assert_eq!((packed[0].first, packed[0].count), (0, 2));
        assert_eq!((packed[1].first, packed[1].count), (2, 1));

        let short = vec!["一。".to_string(), "二。".to_string(), "三。".to_string()];
        let voices = vec!["v".to_string(), "v".to_string(), "w".to_string()];
        let split = chunks(&short, &voices);
        assert_eq!(split.len(), 2, "换音色必须切开");
        assert_eq!((split[0].first, split[0].count), (0, 2));
        assert_eq!((split[1].first, split[1].count), (2, 1));
        assert_eq!(split[1].voice, "w");
    }

    #[test]
    fn short_sentences_share_one_request_without_losing_sentences() {
        let dir = std::env::temp_dir().join(format!("fangce-export-{}", Uuid::new_v4().simple()));
        let calls = Arc::new(AtomicUsize::new(0));
        let seen_calls = calls.clone();
        let sent = Arc::new(Mutex::new(Vec::new()));
        let seen_text = sent.clone();
        let progress = Arc::new(Mutex::new(Vec::new()));
        let seen_progress = progress.clone();
        let result = tauri::async_runtime::block_on(export_book(
            &dir,
            job("r1", vec![chapter(0, &["一句。二句。三句。"])]),
            move |sentences: &[String], _voice: &str| {
                seen_calls.fetch_add(1, Ordering::SeqCst);
                seen_text.lock().expect("text log").push(sentences.join("|"));
                async { Ok(clip()) }
            },
            move |event| {
                seen_progress.lock().expect("progress log").push((event.done, event.total))
            },
            || false,
        ))
        .expect("export");
        assert_eq!(calls.load(Ordering::SeqCst), 1, "同一音色的短句只发一次请求");
        assert_eq!(
            sent.lock().expect("text log").as_slice(),
            ["一句。|二句。|三句。"],
            "合批后句子顺序和边界不变"
        );
        assert_eq!(result.chapters, 1);
        assert!(progress.lock().expect("progress log").contains(&(3, 3)), "进度仍按句计数");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn chunks_run_in_a_bounded_window_and_keep_reading_order() {
        let dir = std::env::temp_dir().join(format!("fangce-export-{}", Uuid::new_v4().simple()));
        let tags = ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛", "壬", "癸"];
        let paragraphs: Vec<String> =
            tags.iter().map(|tag| format!("{tag}{}", "长".repeat(499))).collect();
        let borrowed: Vec<&str> = paragraphs.iter().map(String::as_str).collect();
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let calls = Arc::new(AtomicUsize::new(0));
        let active_calls = active.clone();
        let peak_calls = peak.clone();
        let calls_seen = calls.clone();
        let result = tauri::async_runtime::block_on(export_book(
            &dir,
            job("r1", vec![chapter(0, &borrowed)]),
            move |sentences: &[String], _voice: &str| {
                calls_seen.fetch_add(1, Ordering::SeqCst);
                let now = active_calls.fetch_add(1, Ordering::SeqCst) + 1;
                peak_calls.fetch_max(now, Ordering::SeqCst);
                let tag = sentences[0].chars().next().expect("tag").to_string();
                let active = active_calls.clone();
                async move {
                    // The first chunk finishes last; buffered must still yield in order.
                    let wait = if tag == "甲" { 25 } else { 5 };
                    tokio::time::sleep(Duration::from_millis(wait)).await;
                    active.fetch_sub(1, Ordering::SeqCst);
                    Ok(EdgeClip {
                        audio: base64::engine::general_purpose::STANDARD.encode(tag.as_bytes()),
                        words: vec![],
                    })
                }
            },
            |_| {},
            || false,
        ))
        .expect("export");
        assert_eq!(calls.load(Ordering::SeqCst), 10);
        assert_eq!(peak.load(Ordering::SeqCst), MAX_IN_FLIGHT_CHUNKS, "并发窗口必须封顶");
        assert_eq!(result.chapters, 1);
        let audio = std::fs::read(dir.join(chapter_file(0, "第0章"))).expect("mp3");
        assert_eq!(audio, "甲乙丙丁戊己庚辛壬癸".as_bytes(), "音频必须按阅读顺序拼接");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn short_chapters_fill_the_window_across_chapter_boundaries() {
        let dir = std::env::temp_dir().join(format!("fangce-export-{}", Uuid::new_v4().simple()));
        let paragraphs: Vec<String> =
            ["一", "二", "三"].iter().map(|tag| format!("{tag}{}", "长".repeat(499))).collect();
        let chapters: Vec<ChapterContent> = paragraphs
            .iter()
            .enumerate()
            .map(|(index, text)| chapter(index, &[text.as_str()]))
            .collect();
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let events = Arc::new(Mutex::new(Vec::new()));
        let active_calls = active.clone();
        let peak_calls = peak.clone();
        let events_seen = events.clone();
        let result = tauri::async_runtime::block_on(export_book(
            &dir,
            job("r1", chapters),
            move |sentences: &[String], _voice: &str| {
                let now = active_calls.fetch_add(1, Ordering::SeqCst) + 1;
                peak_calls.fetch_max(now, Ordering::SeqCst);
                let tag = sentences[0].chars().next().expect("tag").to_string();
                let active = active_calls.clone();
                async move {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    active.fetch_sub(1, Ordering::SeqCst);
                    Ok(EdgeClip {
                        audio: base64::engine::general_purpose::STANDARD.encode(tag.as_bytes()),
                        words: vec![],
                    })
                }
            },
            move |event| {
                if event.label == "正在合成" {
                    events_seen.lock().expect("event log").push((event.chapter, event.done));
                }
            },
            || false,
        ))
        .expect("export");
        assert_eq!(result.chapters, 3);
        assert_eq!(peak.load(Ordering::SeqCst), 3, "三章的 chunk 必须同时在飞，章边界不能排空窗口");
        for (index, tag) in ["一", "二", "三"].iter().enumerate() {
            let audio = std::fs::read(dir.join(chapter_file(index, &format!("第{index}章"))))
                .expect("chapter mp3");
            assert_eq!(audio, tag.as_bytes());
        }
        let saved: Manifest =
            serde_json::from_slice(&std::fs::read(dir.join(MANIFEST)).expect("manifest"))
                .expect("parse");
        let indices: Vec<usize> = saved.chapters.iter().map(|entry| entry.index).collect();
        assert_eq!(indices, [0, 1, 2], "manifest 必须按章节顺序");
        assert_eq!(
            events.lock().expect("event log").as_slice(),
            [(0, 1), (1, 2), (2, 3)],
            "进度事件必须按阅读顺序递增"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn concatenated_clips_drop_each_inner_id3_tag() {
        let tag = base64::engine::general_purpose::STANDARD;
        let first =
            EdgeClip { audio: tag.encode(b"ID3\x04\x00\x00\x00\x00\x00\x00one"), words: vec![] };
        let second = EdgeClip { audio: tag.encode(b"two"), words: vec![] };
        let combined = concat_clips(&[first, second]).expect("concat");
        let bytes = tag.decode(combined.audio).expect("decode");
        assert_eq!(bytes, b"onetwo");
    }

    #[test]
    fn a_fingerprint_changes_when_one_sentence_changes_voice() {
        let texts = vec!["С.О.".to_string(), "永别了！".to_string()];
        let chinese = fingerprint(&tokens("zh-CN-YunjianNeural", &texts), &texts);
        let mixed = fingerprint(
            &["ru-RU-SvetlanaNeural".to_string(), "zh-CN-YunjianNeural".to_string()],
            &texts,
        );
        assert_ne!(chinese, mixed, "章级缓存必须认得每句用了哪个音色");
    }

    #[test]
    fn cancellation_after_the_last_sentence_commits_no_chapter() {
        let dir = std::env::temp_dir().join(format!("fangce-export-{}", Uuid::new_v4().simple()));
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let result = tauri::async_runtime::block_on(export_book(
            &dir,
            job("r1", vec![chapter(0, &["一句。"])]),
            move |_sentences: &[String], _voice: &str| {
                flag.store(true, Ordering::Relaxed);
                async { Ok(clip()) }
            },
            |_| {},
            || stop.load(Ordering::Relaxed),
        ))
        .expect("export");
        assert!(result.cancelled, "最后一句合成完按暂停，也不能按完成收尾");
        assert_eq!(result.chapters, 0);
        assert!(!dir.join(chapter_file(0, "第0章")).exists());
        std::fs::remove_dir_all(&dir).ok();
    }
}
