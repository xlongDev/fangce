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

use std::collections::HashMap;
use std::future::Future;
use std::path::Path;
use std::time::Duration;

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::document::IMAGE_PARAGRAPH_PREFIX;
use crate::error::{AppError, AppResult};
use crate::library::chapters::ChapterContent;
use crate::tts::EdgeClip;

/// Event carrying export progress. All fields are primitives so the payload
/// can cross the process boundary without a second translation.
pub const EXPORT_EVENT: &str = "tts://export-progress";

const FORMAT: &str = "fangce-audiobook";
const VERSION: u32 = 1;
const MANIFEST: &str = "manifest.json";
/// The Edge service caps one request at 1000 characters. Leave headroom for
/// SSML escaping and for voices that expand abbreviations.
const MAX_UTTERANCE: usize = 900;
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

/// One hash per chapter over everything that changes the audio. The voice
/// token covers the custom endpoint/model/voice triple; the key is absent on
/// purpose, exactly as it is in the utterance cache.
fn fingerprint(voice_token: &str, texts: &[String]) -> String {
    let mut hasher = Sha256::new();
    feed(&mut hasher, "fangce-audiobook-chapter-v1");
    feed(&mut hasher, voice_token);
    for text in texts {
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

fn append_audio(out: &mut Vec<u8>, clip: &EdgeClip) -> AppResult<()> {
    let raw = base64::engine::general_purpose::STANDARD
        .decode(&clip.audio)
        .map_err(|err| AppError::Message(format!("音频解码失败：{err}")))?;
    out.extend_from_slice(mp3_payload(&raw));
    Ok(())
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

/// Runs the whole export against one prepared set of chapters.
///
/// `synthesize` and the two callbacks are injected so the resume and cancel
/// rules can be tested without a network connection or an AppHandle.
pub async fn export_book<F, Fut, P, C>(
    dir: &Path,
    job: ExportJob,
    synthesize: F,
    progress: P,
    cancelled: C,
) -> AppResult<AudiobookExportSummary>
where
    F: Fn(&str) -> Fut + Send,
    Fut: Future<Output = AppResult<EdgeClip>> + Send,
    P: Fn(AudiobookExportProgress) + Send,
    C: Fn() -> bool + Send,
{
    let ExportJob { book_id, request_id, title, voice, voice_token, chapters } = job;
    let planned: Vec<(ChapterContent, Vec<String>, String)> = chapters
        .into_iter()
        .filter_map(|chapter| {
            let texts = sentences(&chapter.paragraphs);
            if texts.is_empty() {
                return None;
            }
            let finger = fingerprint(&voice_token, &texts);
            Some((chapter, texts, finger))
        })
        .collect();
    let total: usize = planned.iter().map(|(_, texts, _)| texts.len()).sum();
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

    for (chapter, texts, finger) in planned {
        let index = chapter.idx;

        // 整章跳过也要看暂停标志：全缓存的书一秒跑完，句边界一次都不经过，
        // 不然读者点了暂停却拿到「导出完成」。
        if cancelled() {
            stopped = true;
            break;
        }

        if let Some(entry) = reusable.get(&index).filter(|entry| entry.fingerprint == finger) {
            manifest.chapters.push(entry.clone());
            skipped += 1;
            done += texts.len();
            emit(done, index, &chapter.title, "已导出，跳过", false);
            continue;
        }

        let mut audio = Vec::new();
        let mut chapter_skips = 0usize;
        for (sentence, text) in texts.iter().enumerate() {
            if cancelled() {
                stopped = true;
                break;
            }
            let mut clip = None;
            let mut last_error = None;
            let mut empty_audio = false;
            for attempt in 0..SYNTH_ATTEMPTS {
                match synthesize(text).await {
                    Ok(got) => {
                        clip = Some(got);
                        break;
                    }
                    Err(err) => {
                        // A clean `turn.end` with zero frames is deterministic
                        // for this text+voice pair. Three retries only spend
                        // three sockets; leave the sentence for the summary.
                        if matches!(err, AppError::EmptyAudio(_)) {
                            empty_audio = true;
                            last_error = Some(err);
                            break;
                        }
                        let wait = retry_wait(attempt, err.is_transient());
                        last_error = Some(err);
                        if let Some(wait) = wait {
                            // Cancellation is honoured in the backoff too:
                            // a cooling-down retry must not add a dead wait
                            // after the reader already pressed stop.
                            if cancelled() {
                                stopped = true;
                                break;
                            }
                            tokio::time::sleep(wait).await;
                            if cancelled() {
                                stopped = true;
                                break;
                            }
                        }
                    }
                }
            }
            if stopped {
                break;
            }
            let clip = match clip {
                Some(clip) => clip,
                None if empty_audio => {
                    skipped_sentences.push(SkippedUtterance {
                        chapter: index + 1,
                        sentence: sentence + 1,
                        text: clip_text(text, 120),
                    });
                    chapter_skips += 1;
                    done += 1;
                    emit(done, index, &chapter.title, "跳过无法朗读的句子", false);
                    continue;
                }
                None => {
                    // Keep the provider's own message ("Edge 语音请求超时…")
                    // and say where it happened, so a retry-exhausted run is
                    // actionable rather than just "something went wrong".
                    return Err(AppError::Message(format!(
                        "第 {} 章第 {} 句合成失败：{}",
                        index + 1,
                        sentence + 1,
                        last_error.expect("a failed attempt always records its error")
                    )));
                }
            };
            append_audio(&mut audio, &clip)?;
            done += 1;
            emit(done, index, &chapter.title, "正在合成", false);
        }
        // A couple of foreign quotes are a gap in an otherwise good chapter;
        // a chapter that is mostly unpronounceable is a wrong voice. Fail it
        // instead of shipping a near-empty MP3 that looks like a successful one.
        if chapter_skips * 2 >= texts.len() {
            return Err(AppError::Message(format!(
                "第 {} 章有 {}/{} 句无法用当前音色朗读，请切换音色后重新导出",
                index + 1,
                chapter_skips,
                texts.len()
            )));
        }
        // 最后一句合成完才按暂停：句边界已经过了，写盘前再看一次，
        // 否则这一章写完就正常收尾，暂停同样被吞掉。
        if stopped || cancelled() {
            stopped = true;
            break;
        }

        let file = chapter_file(index, &chapter.title);
        write_atomic(&dir.join(&file), &audio)?;
        let bytes = audio.len();
        manifest.chapters.push(ManifestChapter {
            index,
            title: chapter.title,
            file,
            chars: texts.iter().map(|text| text.chars().count()).sum(),
            bytes,
            fingerprint: finger,
        });
        // A manifest written per chapter is what makes a crash resumable: an
        // unfinished chapter is simply absent from it and will be redone.
        write_manifest(dir, &manifest)?;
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
        cancelled: stopped,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tts::EdgeWord;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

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
        }
    }

    fn job(request_id: &str, chapters: Vec<ChapterContent>) -> ExportJob {
        ExportJob {
            book_id: "b".into(),
            request_id: request_id.into(),
            title: "书".into(),
            voice: "voice-a".into(),
            voice_token: "voice-a".into(),
            chapters,
        }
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
            move |_text: &str| {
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
            move |_text: &str| {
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
            move |text: &str| {
                seen.fetch_add(1, Ordering::SeqCst);
                let unusable = text == "二句。";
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
        // No retry: an empty answer after a clean turn.end is deterministic.
        assert_eq!(calls.load(Ordering::SeqCst), 3);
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
            move |_text: &str| {
                seen.fetch_add(1, Ordering::SeqCst);
                async { Err(AppError::EmptyAudio("该句没有音频".into())) }
            },
            |_| {},
            || false,
        ))
        .expect_err("a near-empty chapter must not look like a successful export");
        assert_eq!(calls.load(Ordering::SeqCst), 2);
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
        let old_finger = fingerprint("voice-a", &old_texts);
        let old_file = chapter_file(0, &old.title);
        std::fs::write(dir.join(&old_file), b"mp3").expect("old mp3");
        let manifest = Manifest {
            format: FORMAT.to_string(),
            version: VERSION,
            book_id: "b".into(),
            book_title: "书".into(),
            voice: "voice-a".into(),
            voice_token: "voice-a".into(),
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
        let synthesize = move |_text: &str| {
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
        let synthesize = move |_text: &str| {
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
        // The flag is checked between sentences, so the in-flight one finishes
        // but the remaining two are never requested.
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(result.cancelled);
        assert_eq!(result.chapters, 0, "半章不写进 manifest，下次才会重做");

        // A pre-cancelled run synthesises nothing at all.
        let calls2 = Arc::new(AtomicUsize::new(0));
        let seen2 = calls2.clone();
        let result2 = tauri::async_runtime::block_on(export_book(
            &dir,
            job("r2", vec![chapter(0, &["一句。", "二句。"])]),
            move |_text: &str| {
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
            voice: "voice-a".into(),
            voice_token: "voice-a".into(),
            chapters: vec![ManifestChapter {
                index: 0,
                title: old.title.clone(),
                file,
                chars: 2,
                bytes: 3,
                fingerprint: fingerprint("voice-a", &old_texts),
            }],
        };
        std::fs::write(dir.join(MANIFEST), serde_json::to_vec(&manifest).expect("json"))
            .expect("manifest");

        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let result = tauri::async_runtime::block_on(export_book(
            &dir,
            job("r1", vec![old]),
            move |_text: &str| {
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
    fn cancellation_after_the_last_sentence_commits_no_chapter() {
        let dir = std::env::temp_dir().join(format!("fangce-export-{}", Uuid::new_v4().simple()));
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let result = tauri::async_runtime::block_on(export_book(
            &dir,
            job("r1", vec![chapter(0, &["一句。"])]),
            move |_text: &str| {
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
