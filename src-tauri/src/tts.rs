//! Edge TTS: Microsoft's read-aloud service, the engine behind the voices no
//! platform ships locally.
//!
//! The reader's default voice is Yunjian, and Yunjian does not exist in
//! `AVSpeechSynthesisVoice` or any other OS list — it is a service voice
//! (`zh-CN-YunjianNeural`). Supporting "read in Yunjian" therefore means
//! speaking to that service, which is why this module exists at all.
//!
//! It runs on the Rust side deliberately. The webview cannot make this call
//! itself: the handshake needs a `Cookie` and an `Origin` the browser refuses
//! to let script set, and the `Sec-MS-GEC` token is a hash of the raw clock,
//! not of anything the renderer is trusted with. readest reached the same
//! conclusion and routes its own Edge client through Tauri IPC.
//!
//! Protocol notes that cost real debugging time, all verified against the live
//! service before this file was written:
//!
//! * `Sec-MS-GEC` is a v2 token: `<16 hex cs64>-<64 hex modified SHA-256>`.
//!   The service refuses the old v1 (plain SHA-256) token with a bare `403`.
//!   Ticks are Windows file-time rounded down to five minutes (~1.3e17, so
//!   integers only — a double cannot hold it); the digest folds the first
//!   seven bytes into its initial state and CS64 mixes them back in. Ported
//!   from `rany2/edge-tts`'s `drm.py`, pinned by reference vectors in tests.
//! * `Sec-MS-GEC-Version` must track a current Edge build. A stale version is
//!   answered with a bare `403` on the handshake and nothing else.
//! * The synthesis socket and the voice list are both on
//!   `speech.platform.bing.com`, with the key as `TrustedClientToken`. The
//!   alternative `api.msedgeservices.com` host answered with v1 tokens but
//!   stalled mid-book on this network; DeepRead uses this endpoint and
//!   completes the same books, so the two were aligned.
//! * A `Cookie: muid=<32 random hex>;` is required. Without it the handshake
//!   is also refused with `403`.
//! * One socket per utterance. Keeping one warm is cheaper, but the service
//!   and the proxies in between drop idle connections without saying so: a
//!   turn then hangs until the timeout, and every retry on that same socket
//!   hangs too. DeepRead opens a fresh connection per sentence and completes
//!   whole books on the same network, so that reliability wins over the
//!   handshake cost.
//! * Text frames and binary frames share one envelope: header lines, a blank
//!   line, then the body. The body of `audio.metadata` is the only place the
//!   per-word timings appear.

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::net::{TcpStream, lookup_host};
use tokio_tungstenite::tungstenite::Error as WsError;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::handshake::client::Request as WsRequest;
use tokio_tungstenite::tungstenite::http::{HeaderName, HeaderValue, Response, StatusCode};
use tokio_tungstenite::{Connector, MaybeTlsStream, WebSocketStream, client_async_tls_with_config};

use crate::ai::AiConfig;
use crate::error::{AppError, AppResult};

/// The public token every Edge client sends. It is not a secret — it ships in
/// the browser extension this endpoint belongs to — and the service takes it as
/// identification, not authentication.
const TRUSTED_CLIENT_TOKEN: &str = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";

/// The Edge build whose signature the service currently accepts. Bumping this
/// is the fix when every handshake starts coming back `403`.
const CHROMIUM_VERSION: &str = "143.0.3650.75";

const VOICES_URL: &str =
    "https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/voices/list";
const WSS_URL: &str = "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1";
/// The same host, spelled out because opening a socket needs an address and
/// `WSS_URL` is only a string.
const WSS_HOST: &str = "speech.platform.bing.com";

const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) \
     AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0";

/// Header block the handshake needs, as `(name, value)` so it can be built
/// without a macro or a builder type.
const HANDSHAKE_HEADERS: [(&str, &str); 6] = [
    ("pragma", "no-cache"),
    ("cache-control", "no-cache"),
    ("origin", "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold"),
    ("accept-encoding", "gzip, deflate, br, zstd"),
    ("accept-language", "en-US,en;q=0.9"),
    ("user-agent", USER_AGENT),
];

/// Audio constraints. 24 kHz mono MP3 at 48 kbps is what the service's own
/// client asks for and what `decodeAudioData` handles everywhere.
const OUTPUT_FORMAT: &str = "audio-24khz-48kbitrate-mono-mp3";

/// Metadata offsets are in 100-nanosecond ticks.
const TICKS_PER_SECOND: f64 = 10_000_000.0;

/// One utterance per request. The cap is not the service's limit: it is the
/// reader's own guarantee that a request is a sentence and not a chapter, which
/// keeps a stalled request cheap to abandon and the audio small enough to hold
/// a couple of clips ahead of the voice.
const MAX_TEXT_CHARS: usize = 1_000;

/// TCP + TLS handshake budget. A healthy handshake finishes well under a
/// second, so ten seconds already leaves room for the dual-stack fallback in
/// [`connect`] without holding a sentence hostage to a dead route.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// How long one export utterance may take *after* the socket is up. The
/// service's free endpoint occasionally answers a sentence in well over 30s;
/// cutting it off there and retrying lands all three attempts in the same slow
/// window, which is why a single hard 30s budget lost whole books.
const SYNTH_TIMEOUT: Duration = Duration::from_secs(120);

/// The reader's budget for one sentence. A person is waiting at the end of the
/// current clip: 120s (times three attempts) turned a stalled turn into minutes
/// of silence. Export keeps the long budget above; reading fails fast enough
/// for the frontend to skip the sentence or report a dead service.
const READER_SYNTH_TIMEOUT: Duration = Duration::from_secs(20);

/// No frame at all for this long means the socket is dead, even if it has not
/// closed. Checked per frame so a slow turn that keeps streaming is never cut
/// off while a silent one is abandoned well before the overall budget.
const FRAME_IDLE_TIMEOUT: Duration = Duration::from_secs(10);

/// One voice synthesis, whether it answers over the Edge socket or an HTTP
/// `/audio/speech`, may not take longer than this.
const CUSTOM_SPEAK_TIMEOUT: Duration = Duration::from_secs(30);
const LIST_TIMEOUT: Duration = Duration::from_secs(15);

/// Seconds to add to the local clock.
///
/// The signature is validated against the *service's* clock, so a machine whose
/// time has drifted is refused on every handshake and cannot recover on its
/// own. A refusal carries the server's own `Date`, which is enough to learn the
/// offset; `edge-tts` carries the same correction for the same reason.
static CLOCK_SKEW: AtomicI64 = AtomicI64::new(0);

type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn local_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or(0)
}

fn now_seconds() -> i64 {
    local_seconds() + CLOCK_SKEW.load(Ordering::Relaxed)
}

/// The `Sec-MS-GEC` v2 token: `<16 hex cs64>-<64 hex modified SHA-256>`.
///
/// The service refuses the old v1 (plain SHA-256) token with a bare 403. The
/// material is Windows file-time ticks rounded down to five minutes, folded
/// into a modified SHA-256 (first seven bytes seed the initial state) plus a
/// CS64 mix keyed by that digest. Ported from `rany2/edge-tts`'s `drm.py`;
/// [`tests::the_signature_matches_the_reference_implementation`] pins it so a
/// drift shows up here rather than as a live 403.
pub fn sec_ms_gec(unix_seconds: i64) -> String {
    const WIN_EPOCH: i64 = 11_644_473_600;
    let ticks = (unix_seconds + WIN_EPOCH) / 300 * 300 * 10_000_000;
    let material = format!("{ticks}{TRUSTED_CLIENT_TOKEN}");
    let data = material.as_bytes();
    let digest = sha256_digest(data);
    let (cs_first, cs_second) = cs64_digest(data, &digest);
    let mut cs64 = [0u8; 8];
    cs64[..4].copy_from_slice(&cs_first.to_le_bytes());
    cs64[4..].copy_from_slice(&cs_second.to_le_bytes());
    format!("{}-{}", hex_upper(&cs64), hex_upper(&digest))
}

/* -------------------------------------------------------------------------- */
/* Sec-MS-GEC v2 digest, ported from rany2/edge-tts master's drm.py.           */
/* -------------------------------------------------------------------------- */

/// Standard SHA-256 round constants, except [14] is replaced for the init
/// construction.
const SHA256_ROUND_CONSTANTS: [u32; 64] = [
    0x428A2F98, 0x71374491, 0xB5C0FBCF, 0xE9B5DBA5, 0x3956C25B, 0x59F111F1, 0x923F82A4, 0xAB1C5ED5,
    0xD807AA98, 0x12835B01, 0x243185BE, 0x550C7DC3, 0x72BE5D74, 0x80DEB1FE, 0x9BDC06A7, 0xC19BF174,
    0xE49B69C1, 0xEFBE4786, 0x0FC19DC6, 0x240CA1CC, 0x2DE92C6F, 0x4A7484AA, 0x5CB0A9DC, 0x76F988DA,
    0x983E5152, 0xA831C66D, 0xB00327C8, 0xBF597FC7, 0xC6E00BF3, 0xD5A79147, 0x06CA6351, 0x14292967,
    0x27B70A85, 0x2E1B2138, 0x4D2C6DFC, 0x53380D13, 0x650A7354, 0x766A0ABB, 0x81C2C92E, 0x92722C85,
    0xA2BFE8A1, 0xA81A664B, 0xC24B8B70, 0xC76C51A3, 0xD192E819, 0xD6990624, 0xF40E3585, 0x106AA070,
    0x19A4C116, 0x1E376C08, 0x2748774C, 0x34B0BCB5, 0x391C0CB3, 0x4ED8AA4A, 0x5B9CCA4F, 0x682E6FF3,
    0x748F82EE, 0x78A5636F, 0x84C87814, 0x8CC70208, 0x90BEFFFA, 0xA4506CEB, 0xBEF9A3F7, 0xC67178F2,
];
const SHA256_ADJUSTMENT: u32 = 0xC9DC06A7;
const SHA256_BLOCK_CONSTANTS: [u32; 64] = {
    let mut constants = SHA256_ROUND_CONSTANTS;
    constants[14] = SHA256_ADJUSTMENT;
    constants
};
const SHA256_INITIAL: [u32; 8] = [
    0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A, 0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19,
];
/// Compression seed, not the standard IV.
const SHA256_STATE: [u32; 8] = [
    0xFD9FBEA2, 0x91243CE7, 0xBE499094, 0xCD2E1E0A, 0x6C006F49, 0x04BD35AB, 0xFEB0A7E4, 0x03EFFBD2,
];
const SHA256_SCHEDULE: [u32; 14] = [
    0xEB24BF9E, 0x1558691F, 0xA0C09EE2, 0x0CFA32BA, 0xA622EE8C, 0xD1DD9491, 0xC0DD25A0, 0xF9E70AB6,
    0xF0C31573, 0x7058CE4E, 0x7188E606, 0x00E5AB33, 0xD258B060, 0x72766564,
];
const SHA256_SIGMA0_ADJUSTMENT: u32 = 0x059C0B80;
const SHA256_SIGMA1_ADJUSTMENT: u32 = 0x000B92C0;
const CS64_COEFFICIENTS: [(u32, u32); 14] = [
    (0xE82E91B1, 0xB32700D0),
    (0x44DE24C6, 0x88DFF51D),
    (0x3BEB65BC, 0x29514038),
    (0xC89C5933, 0xB328CBDF),
    (0x8D1EC211, 0xD405B4D5),
    (0x314EF5D5, 0x26E55F3C),
    (0xE92491B1, 0x607801C6),
    (0xF0A5B9D5, 0x82B2C1FB),
    (0x06064CF3, 0xFA51A3DA),
    (0xDA79FA60, 0x207CC464),
    (0xBED20560, 0x3C3C74F3),
    (0x89F9C9F8, 0xD2D14B61),
    (0x35FA38C6, 0xBB04A2C1),
    (0xCB49E3C6, 0xC5626167),
];
const CS64_FACTOR: u32 = 0x82893933;
const CS64_ADJUSTMENT0: u32 = 0xF2F90B1A;
const CS64_ADJUSTMENT1: u32 = 0x0B1A0000;

fn rol16(value: u32) -> u32 {
    value.rotate_left(16)
}

fn small_sigma0(value: u32) -> u32 {
    (value >> 7) ^ (value << 25) ^ (value >> 18) ^ (value << 14) ^ (value >> 3)
}

fn small_sigma1(value: u32) -> u32 {
    (value >> 17) ^ (value << 15) ^ (value >> 19) ^ (value << 13) ^ (value >> 10)
}

fn big_sigma0(value: u32) -> u32 {
    value.rotate_right(2) ^ value.rotate_right(13) ^ value.rotate_right(22)
}

fn big_sigma1(value: u32) -> u32 {
    value.rotate_right(6) ^ value.rotate_right(11) ^ value.rotate_right(25)
}

/// `W[i] = σ1(W[i-2]) + W[i-7] + σ0(W[i-15]) + W[i-16]`. Mod-2^32 addition,
/// so each term may be truncated independently.
fn expand_schedule(words: &mut Vec<u32>, first_word: usize) {
    for index in first_word..64 {
        let sigma1 = small_sigma1(words[index - 2]);
        let sigma0 = small_sigma0(words[index - 15]);
        words.push(
            sigma1
                .wrapping_add(words[index - 7])
                .wrapping_add(sigma0)
                .wrapping_add(words[index - 16]),
        );
    }
}

fn sha256_rounds(state: [u32; 8], words: &[u32], first_round: usize) -> [u32; 8] {
    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
    let constants: &[u32; 64] =
        if first_round == 14 { &SHA256_BLOCK_CONSTANTS } else { &SHA256_ROUND_CONSTANTS };
    for index in first_round..64 {
        let t1 = h
            .wrapping_add(big_sigma1(e))
            .wrapping_add(g ^ (e & (f ^ g)))
            .wrapping_add(constants[index])
            .wrapping_add(words[index]);
        let t2 = big_sigma0(a).wrapping_add((a & b) | (c & (a | b)));
        h = g;
        g = f;
        f = e;
        e = d.wrapping_add(t1);
        d = c;
        c = b;
        b = a;
        a = t1.wrapping_add(t2);
    }
    [a, b, c, d, e, f, g, h]
}

/// Fold the material's first seven bytes into the compression seed: 14 zero
/// words + the first three bytes + the next four, then a fixed schedule for
/// W[16..30] (XOR corrections at 16/29) and a custom W[30].
fn sha256_init(data: &[u8]) -> [u32; 8] {
    let mut words = vec![0u32; 14];
    words.push(u32::from_be_bytes([0, data[0], data[1], data[2]]));
    words.push(u32::from_be_bytes([data[3], data[4], data[5], data[6]]));
    for index in 16..30 {
        let mut value = SHA256_SCHEDULE[index - 16];
        let sigma1 = small_sigma1(words[index - 2]);
        value = value.wrapping_add(if index == 16 {
            sigma1 ^ SHA256_SIGMA1_ADJUSTMENT
        } else {
            sigma1
        });
        if index >= 21 {
            value = value.wrapping_add(words[index - 7]);
        }
        if index >= 29 {
            let sigma0 = small_sigma0(words[index - 15]);
            value = value.wrapping_add(if index == 29 {
                sigma0 ^ SHA256_SIGMA0_ADJUSTMENT
            } else {
                sigma0
            });
        }
        words.push(value);
    }
    words.push(
        small_sigma1(words[28])
            .wrapping_add(words[23])
            .wrapping_add(small_sigma0(words[15]))
            .wrapping_add(words[14])
            .wrapping_add(SHA256_ADJUSTMENT)
            .wrapping_sub(SHA256_ROUND_CONSTANTS[14]),
    );
    expand_schedule(&mut words, 31);
    let working = sha256_rounds(SHA256_STATE, &words, 14);
    let mut state = [0u32; 8];
    for (slot, (initial, worked)) in state.iter_mut().zip(SHA256_INITIAL.iter().zip(working.iter()))
    {
        *slot = initial.wrapping_add(*worked);
    }
    state
}

/// Modified SHA-256: the first seven bytes seed the state, and the rest is
/// padded with `length = 57 + len(data)` (Python's `(55 - length) % 64` on a
/// negative length wraps positive, hence the explicit modulo).
fn sha256_digest(data: &[u8]) -> [u8; 32] {
    debug_assert!(data.len() >= 7, "the token material is far longer than 7 bytes");
    let length = 57 + data.len();
    let zeros = (55 + 64 - length % 64) % 64;
    let mut padded = Vec::with_capacity(data.len() + zeros + 10);
    padded.extend_from_slice(&data[7..]);
    padded.push(0x80);
    let target = padded.len() + zeros;
    padded.resize(target, 0);
    padded.extend_from_slice(&((length as u64) * 8).to_be_bytes());
    let mut state = sha256_init(&data[..7]);
    for block in padded.chunks(64) {
        let mut words = Vec::with_capacity(64);
        for word in block.chunks(4) {
            words.push(u32::from_be_bytes([word[0], word[1], word[2], word[3]]));
        }
        expand_schedule(&mut words, 16);
        let working = sha256_rounds(state, &words, 0);
        for index in 0..8 {
            state[index] = state[index].wrapping_add(working[index]);
        }
    }
    let mut digest = [0u8; 32];
    for (index, word) in state.iter().enumerate() {
        digest[index * 4..index * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    digest
}

/// CS64: keyed by the digest's first eight bytes, mixing the material into
/// two u32s.
fn cs64_digest(data: &[u8], digest: &[u8; 32]) -> (u32, u32) {
    let key_a = u32::from_le_bytes([digest[0], digest[1], digest[2], digest[3]]) | 1;
    let key_b = u32::from_le_bytes([digest[4], digest[5], digest[6], digest[7]]) | 1;
    let factors = [key_a.wrapping_mul(CS64_FACTOR), key_b.wrapping_mul(CS64_FACTOR)];
    let mut terms: Vec<u32> = CS64_COEFFICIENTS
        .iter()
        .enumerate()
        .map(|(index, (coefficient, _))| coefficient.wrapping_mul(factors[index % 2]))
        .collect();
    let mut offsets: Vec<u32> = CS64_COEFFICIENTS.iter().map(|(_, offset)| *offset).collect();
    // A `\x00` prefix plus the material, cut into little-endian words and
    // padded to an even count.
    let mut buffer = Vec::with_capacity(1 + data.len() + 3);
    buffer.push(0);
    buffer.extend_from_slice(data);
    let padded_len = buffer.len().div_ceil(4) * 4;
    buffer.resize(padded_len, 0);
    let mut words: Vec<u32> = buffer
        .chunks(4)
        .map(|word| u32::from_le_bytes([word[0], word[1], word[2], word[3]]))
        .collect();
    if words.len() % 2 == 1 {
        words.push(0);
    }
    for (index, word) in words.iter().enumerate() {
        let word = *word;
        let mut term = word.wrapping_mul(if index % 2 == 0 { key_a } else { key_b });
        let mut offset =
            rol16(word).wrapping_mul(if index % 2 == 0 { 0xEF05_69FB } else { 0xC317_13DB });
        if index == 0 {
            term = term.wrapping_add(CS64_ADJUSTMENT0.wrapping_mul(factors[0]));
            offset = offset.wrapping_add(CS64_ADJUSTMENT1);
        }
        terms.push(term);
        offsets.push(offset);
    }
    let mut swap_acc: u32 = 0;
    let mut swap_last: u32 = 0;
    let mut state: u32 = 0;
    let mut acc: u32 = 0;
    for index in (0..terms.len()).step_by(2) {
        let x = terms[index];
        let y = terms[index + 1];
        let t = rol16(offsets[index].wrapping_add(x));
        let q = t.wrapping_mul(0x76F5_0F34);
        swap_acc = swap_acc.wrapping_add(rol16(q).wrapping_mul(0xC3EF_EA97).wrapping_add(q));
        let t = rol16(offsets[index + 1].wrapping_add(y));
        let q = t.wrapping_mul(0x1881_CE3C);
        swap_last = rol16(q).wrapping_mul(0x35BD_1EC9).wrapping_add(q);
        swap_acc = swap_acc.wrapping_add(swap_last);
        state = state.wrapping_mul(key_a).wrapping_add(x);
        state = rol16(state).wrapping_mul(0xCF98_B111);
        state = rol16(state).wrapping_mul(0x8708_5B9F);
        state = rol16(state).wrapping_mul(0x12CE_B96D);
        state = rol16(state).wrapping_mul(0x257E_1D83);
        acc = acc.wrapping_add(state);
        let mut t = state.wrapping_mul(key_b).wrapping_add(y);
        t = rol16(t).wrapping_mul(0xA274_16F5);
        t = rol16(t).wrapping_mul(0xD383_96FF);
        state = rol16(rol16(t).wrapping_mul(0x7C93_2B89)).wrapping_mul(0xBFA4_9F69);
        acc = acc.wrapping_add(state);
    }
    (swap_last ^ state, swap_acc ^ acc)
}

fn hex_upper(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        // Writing into a String cannot fail.
        let _ = write!(out, "{byte:02X}");
    }
    out
}

/// A random `muid`, the cookie value the handshake requires. Reusing the UUID
/// crate keeps this from needing a random-number dependency of its own.
fn muid() -> String {
    uuid::Uuid::new_v4().simple().to_string().to_uppercase()
}

/// The `X-Timestamp` both requests carry. Not a standard HTTP date, and not
/// worth normalising: the service parses its own format.
fn timestamp() -> String {
    chrono::Utc::now()
        .format("%a %b %d %Y %H:%M:%S GMT+0000 (Coordinated Universal Time)")
        .to_string()
}

/// One word the service reports, `at` seconds from the start of the clip.
///
/// `Deserialize` is for the disk cache: a cached clip must carry its word
/// timings back or the reader's word-level wash would silently degrade to a
/// whole-sentence highlight on every replay.
#[derive(specta::Type, Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EdgeWord {
    pub at: f64,
    pub text: String,
}

/// One utterance: its audio, and where each word sits inside it.
///
/// `Deserialize` is for the disk cache, same reason as [`EdgeWord`].
#[derive(specta::Type, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeClip {
    /// 24 kHz mono MP3, base64.
    ///
    /// Base64 inside the same payload as the timings rather than a raw IPC body
    /// on a second call: the two are useless apart, and one round trip per
    /// sentence is what keeps the prefetch simple.
    pub audio: String,
    pub words: Vec<EdgeWord>,
}

/// A voice the service offers.
#[derive(specta::Type, Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeVoice {
    /// The service's id, e.g. `zh-CN-YunjianNeural`. This is what crosses the
    /// wire on every request, and what the reader's pick is stored as.
    pub short_name: String,
    /// Display name, without the locale prefix and the `Neural` suffix.
    pub name: String,
    pub locale: String,
    /// What the voice is styled for ("Novel", "News", "Dialect"). Yunjian,
    /// Yunxi, Yunxia and Yunyang are all male Mandarin voices that differ only
    /// by this, so it is the one label worth showing.
    pub categories: String,
    /// `"Female"` or `"Male"`, straight from the service. The picker draws a
    /// gender mark beside every name: a reader choosing a voice for a novel is
    /// asking for a voice, and the Latin name says nothing about which one.
    /// Empty for a voice the service did not tag, which the picker draws as
    /// nothing rather than guessing.
    pub gender: String,
}

/// The voice id for a reader's own `/audio/speech` service. A fixed id rather
/// than the configured model: the URI stored in reader settings must survive a
/// model change, and only the backend knows which service answers this id.
/// Its clips carry no word boundaries, so the renderer washes the whole
/// utterance instead (see `edge.ts`).
pub const CUSTOM_VOICE_ID: &str = "custom";

/// Why one attempt did not produce a clip.
#[derive(Debug)]
enum Attempt {
    /// Retrying cannot help.
    Failed(AppError),
    /// The handshake was rejected and the response carried the server's clock.
    Clock(i64),
}

impl From<AppError> for Attempt {
    fn from(err: AppError) -> Self {
        Attempt::Failed(err)
    }
}

fn http() -> AppResult<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(LIST_TIMEOUT)
        // Bound to IPv4 on purpose: the host is dual-stack, and on a network
        // whose IPv6 route is broken reqwest's happy eyeballs still settles on
        // the address that connects and then resets, so most fetches fail.
        // ponytail: an IPv6-only network would need a per-address fallback,
        // which reqwest does not expose.
        .local_address(IpAddr::V4(Ipv4Addr::UNSPECIFIED))
        .build()
        .map_err(|err| AppError::Message(format!("无法创建 HTTP 客户端：{err}")))
}

/// Network failures are reported in the reader's own words: a raw `reqwest`
/// string names the URL and tells someone listening to a book nothing.
fn offline(what: &str, err: reqwest::Error) -> AppError {
    if err.is_timeout() || err.is_connect() {
        AppError::Message(format!("{what}失败：无法连接 Edge 语音服务，请检查网络"))
    } else {
        AppError::Message(format!("{what}失败：{err}"))
    }
}

/// Every voice the service offers, in the reader's own sort order: locale, then
/// name, with plain byte comparison so the list never reshuffles between runs.
pub async fn voices() -> AppResult<Vec<EdgeVoice>> {
    let url = format!("{VOICES_URL}?trustedclienttoken={TRUSTED_CLIENT_TOKEN}");
    let response =
        http()?.get(&url).send().await.map_err(|err| offline("获取 Edge 语音列表", err))?;
    if !response.status().is_success() {
        return Err(AppError::Message(format!("Edge 语音列表返回 {}", response.status().as_u16())));
    }
    let raw: Vec<RawVoice> = response
        .json()
        .await
        .map_err(|err| AppError::Message(format!("Edge 语音列表无法解析：{err}")))?;

    let mut voices: Vec<EdgeVoice> = raw
        .into_iter()
        .map(|voice| EdgeVoice {
            name: display_name(&voice.short_name, &voice.locale),
            short_name: voice.short_name,
            locale: voice.locale,
            categories: voice.tag.categories.join(" / "),
            gender: voice.gender,
        })
        .collect();
    voices.sort_by(|a, b| {
        (a.locale.as_str(), a.name.as_str()).cmp(&(b.locale.as_str(), b.name.as_str()))
    });
    Ok(voices)
}

/// `zh-CN-YunjianNeural` in `zh-CN` comes back as `Yunjian` — the service never
/// localises names, so the id is the only place the bare name exists.
fn display_name(short_name: &str, locale: &str) -> String {
    let tail = short_name
        .strip_prefix(locale)
        .and_then(|rest| rest.strip_prefix('-'))
        .unwrap_or(short_name);
    tail.strip_suffix("Neural").unwrap_or(tail).to_string()
}

/// Reads one utterance.
///
/// There is no rate here, and that is the whole design: every clip comes back at
/// the service's own pace and the reader's speed is applied to the samples as
/// they are scheduled (see `features/reader/timeStretch`). Sending it would make
/// every clip a function of the speed it was asked for, so one speed change
/// would throw away everything already synthesised and refetch it — which is the
/// stall this avoids. It also keeps the clip's word timings honest: they are
/// measured against rate-1.0 audio, and one timeline is what the highlight
/// reads.
pub async fn speak(text: &str, voice: &str) -> AppResult<EdgeClip> {
    let text = validate(text, voice)?;
    speak_with(|| turn(text, voice, READER_SYNTH_TIMEOUT)).await
}

/// One synthesis without the reader's retry policy.
///
/// Audiobook export already retries every utterance three times with a longer
/// cool-down for dropped sockets (`tts_export::retry_wait`). Letting `speak`
/// also retry here would turn one export sentence into nine sockets and burn
/// the endpoint's quota, so the export closure calls this instead.
pub async fn speak_once(text: &str, voice: &str) -> AppResult<EdgeClip> {
    let text = validate(text, voice)?;
    speak_once_with(|| turn(text, voice, SYNTH_TIMEOUT)).await
}

fn validate<'a>(text: &'a str, voice: &str) -> AppResult<&'a str> {
    let text = text.trim();
    if text.is_empty() {
        return Err(AppError::InvalidArgument("没有可朗读的文本".into()));
    }
    if text.chars().count() > MAX_TEXT_CHARS {
        return Err(AppError::InvalidArgument(format!(
            "单次朗读最长 {MAX_TEXT_CHARS} 字，请分段朗读"
        )));
    }
    check_voice(voice)?;
    Ok(text)
}

/// Retries for the reader: one clock correction, two transient reconnects.
///
/// The old policy spent its single retry on whichever failure came first, so a
/// clock correction left a reset connection with no retry at all — and an
/// immediate retry often landed in the same reset window. Backing off briefly
/// is what turns `os error 54` into a pause the reader rarely notices. A
/// [`AppError::Timeout`] is not transient: retrying a silent socket would put
/// another 20s of silence in front of the reader for no gain.
const READER_RETRY_BACKOFF: [Duration; 2] =
    [Duration::from_millis(200), Duration::from_millis(400)];

async fn speak_with<F, Fut>(mut attempt: F) -> AppResult<EdgeClip>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<EdgeClip, Attempt>>,
{
    let mut corrected = false;
    let mut retried = 0usize;
    loop {
        match attempt().await {
            Ok(clip) => return Ok(clip),
            Err(Attempt::Clock(server)) if !corrected => {
                corrected = true;
                CLOCK_SKEW.store(server - local_seconds(), Ordering::Relaxed);
                tracing::info!(skew = server - local_seconds(), "corrected clock for Edge TTS");
            }
            Err(Attempt::Clock(_)) => return Err(refused_error()),
            Err(Attempt::Failed(err))
                if err.is_transient()
                    && !err.is_timeout()
                    && retried < READER_RETRY_BACKOFF.len() =>
            {
                let wait = READER_RETRY_BACKOFF[retried];
                retried += 1;
                tracing::warn!(error = %err, wait_ms = wait.as_millis(), "Edge 连接瞬时失败，退避后重连");
                tokio::time::sleep(wait).await;
            }
            Err(Attempt::Failed(err)) => return Err(err),
        }
    }
}

/// The export policy: one correction and one immediate retry, unchanged from
/// the loop that predates the reader's backoff. See [`speak_once`].
async fn speak_once_with<F, Fut>(mut attempt: F) -> AppResult<EdgeClip>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<EdgeClip, Attempt>>,
{
    let mut retried = false;
    loop {
        match attempt().await {
            Ok(clip) => return Ok(clip),
            Err(Attempt::Clock(server)) if !retried => {
                retried = true;
                CLOCK_SKEW.store(server - local_seconds(), Ordering::Relaxed);
                tracing::info!(skew = server - local_seconds(), "corrected clock for Edge TTS");
            }
            Err(Attempt::Clock(_)) => return Err(refused_error()),
            Err(Attempt::Failed(err)) if !retried && err.is_transient() => {
                retried = true;
                tracing::warn!(error = %err, "Edge 连接瞬时失败，重新握手一次");
            }
            Err(Attempt::Failed(err)) => return Err(err),
        }
    }
}

fn timeout_error() -> AppError {
    AppError::Timeout("Edge 语音请求超时，请检查网络后重试".into())
}

fn connect_timeout_error() -> AppError {
    AppError::Transient("Edge 语音连接超时，请检查网络后重试".into())
}

fn refused_error() -> AppError {
    AppError::Message("Edge 语音服务拒绝了握手，请稍后重试或切换到系统语音".into())
}

/// The voice id is interpolated into an SSML attribute, so it is validated
/// rather than escaped: a quote in here would inject markup, and no real id
/// contains anything but ASCII letters, digits and hyphens.
fn check_voice(voice: &str) -> AppResult<()> {
    let valid = !voice.is_empty()
        && voice.len() <= 64
        && voice.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
    if valid {
        return Ok(());
    }
    Err(AppError::InvalidArgument(format!("无效的语音标识：{voice}")))
}

/// The catalogue entry for a custom voice, when one is configured.
///
/// One fixed id: the reader's stored pick must survive a model or voice change
/// on the service side. The service's own voice name is the row's category, so
/// the picker says which voice the reader will actually hear.
pub fn custom_voice(config: &AiConfig) -> Option<EdgeVoice> {
    if config.tts_base_url.trim().is_empty() {
        return None;
    }
    Some(EdgeVoice {
        short_name: CUSTOM_VOICE_ID.to_string(),
        name: "自定义语音".to_string(),
        locale: "custom".to_string(),
        categories: config.tts_voice.trim().to_string(),
        gender: String::new(),
    })
}

/// One client for every custom-voice request. A fresh `reqwest::Client` per
/// utterance threw away its connection pool, so consecutive sentences and
/// export chunks paid a new TCP+TLS handshake each; the shared client keeps
/// pooled connections alive between requests.
fn custom_client() -> AppResult<reqwest::Client> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .timeout(CUSTOM_SPEAK_TIMEOUT)
                // Same dual-stack trap as Edge: a host that answers over IPv6
                // but resets one layer up would fail every request on such a
                // network.
                .local_address(IpAddr::V4(Ipv4Addr::UNSPECIFIED))
                .build()
                .map_err(|err| format!("无法创建语音客户端：{err}"))
        })
        .clone()
        .map_err(AppError::Message)
}

/// Synthesises one utterance through the reader's own OpenAI-compatible
/// `/audio/speech` service.
///
/// The response is plain audio bytes; no service of this shape reports word
/// boundaries, so the clip carries none and the renderer falls back to washing
/// the whole utterance. Speed is still applied on playback, not here, which is
/// what keeps a clip reusable at any rate.
pub async fn speak_custom(text: &str, config: &AiConfig) -> AppResult<EdgeClip> {
    let text = text.trim();
    if text.is_empty() {
        return Err(AppError::InvalidArgument("没有可朗读的文本".into()));
    }
    if text.chars().count() > MAX_TEXT_CHARS {
        return Err(AppError::InvalidArgument(format!(
            "单次朗读最长 {MAX_TEXT_CHARS} 字，请分段朗读"
        )));
    }
    let base = crate::net::secure_base_url(&config.tts_base_url, "语音接口地址")?;
    let model = config.tts_model.trim();
    let voice = config.tts_voice.trim();
    if model.is_empty() || voice.is_empty() {
        return Err(AppError::Message(
            "自定义语音尚未配置完整，请到 AI 设置里填写模型和音色".into(),
        ));
    }

    let client = custom_client()?;
    let body = serde_json::json!({
        "model": model,
        "voice": voice,
        "input": text,
        "response_format": "mp3",
    });
    let mut request = client.post(format!("{base}/audio/speech")).json(&body);
    let key = config.tts_api_key.trim();
    if !key.is_empty() {
        request = request.bearer_auth(key);
    }
    let response = request.send().await.map_err(|err| offline("自定义语音合成", err))?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        // The body is the only useful thing a failing service says: an unknown
        // model, a bad voice id, a depleted quota. A bare status throws it away.
        let detail = response.text().await.unwrap_or_default();
        let detail = detail.trim();
        // Character-bounded, not byte-bounded: cutting a UTF-8 string at an
        // arbitrary byte would panic, and a panic in release is a crash.
        let detail = detail.chars().take(300).collect::<String>();
        return Err(AppError::Message(if detail.is_empty() {
            format!("自定义语音接口返回 HTTP {status}")
        } else {
            format!("自定义语音接口返回 HTTP {status}：{detail}")
        }));
    }
    let audio = response
        .bytes()
        .await
        .map_err(|err| AppError::Message(format!("自定义语音没有返回音频：{err}")))?;
    if audio.is_empty() {
        return Err(AppError::Message("自定义语音没有返回音频，请检查接口配置".into()));
    }
    Ok(EdgeClip { audio: STANDARD.encode(&audio), words: Vec::new() })
}

/// XML-escapes the three characters that could end an element early. The text
/// is book content, so `&` and `<` are routine rather than theoretical.
fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// The service escapes the words it reports back; `&amp;` here is a real `&`.
fn unescape(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

/// The SSML for one utterance, with the reader's own locale on the `voice`.
///
/// No `rate` attribute. The service used to be asked to time-stretch, which was
/// the right call while the only alternative was `playbackRate` and its pitch
/// shift — but it tied every clip to the speed it was requested at. The renderer
/// stretches now (see `timeStretch`), so what the service returns is the one
/// canonical reading of the sentence, cacheable for any speed.
fn ssml(text: &str, voice: &str) -> String {
    let locale = voice.split('-').take(2).collect::<Vec<_>>().join("-");
    format!(
        "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='{locale}'>\
         <voice name='{voice}'><prosody pitch='+0Hz' volume='+0%'>{}</prosody></voice>\
         </speak>",
        escape(text)
    )
}

/// The `speech.config` frame. Word boundaries only: sentence boundaries would
/// arrive as a second, redundant cue list for a queue that is already
/// sentence-shaped.
fn speech_config() -> String {
    let config = serde_json::json!({
        "context": {
            "synthesis": {
                "audio": {
                    "metadataoptions": {
                        "sentenceBoundaryEnabled": "false",
                        "wordBoundaryEnabled": "true",
                    },
                    "outputFormat": OUTPUT_FORMAT,
                }
            }
        }
    });
    format!(
        "X-Timestamp:{}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n{config}",
        timestamp()
    )
}

/// The `ssml` frame. The trailing `Z` on `X-Timestamp` is on this request only;
/// it is not a typo here, it is what the service's own client sends.
fn ssml_frame(text: &str, voice: &str) -> String {
    format!(
        "X-RequestId:{}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:{}Z\r\nPath:ssml\r\n\r\n{}",
        uuid::Uuid::new_v4().simple(),
        timestamp(),
        ssml(text, voice)
    )
}

/// One `key:value` line out of a frame header block.
fn header_value<'a>(head: &'a str, key: &str) -> Option<&'a str> {
    head.lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.eq_ignore_ascii_case(key))
        .map(|(_, value)| value.trim())
}

/// Splits a frame into its header block and its body. Both frame kinds share
/// this envelope, so one splitter covers text and binary alike.
fn split_frame(raw: &[u8]) -> (&str, &[u8]) {
    let boundary = raw.windows(4).position(|window| window == b"\r\n\r\n").map(|at| at + 4);
    match boundary {
        Some(at) => {
            (std::str::from_utf8(&raw[..at]).unwrap_or(""), raw.get(at..).unwrap_or_default())
        }
        None => (std::str::from_utf8(raw).unwrap_or(""), &[]),
    }
}

/// A binary frame is `[u16 header length][header][audio]`; the length is
/// declared, so the split does not have to search for it.
fn split_binary(raw: &[u8]) -> Option<(&str, &[u8])> {
    let first = *raw.first()?;
    let second = *raw.get(1)?;
    let length = u16::from_be_bytes([first, second]) as usize;
    let head = std::str::from_utf8(raw.get(2..2 + length)?).ok()?;
    Some((head, raw.get(2 + length..)?))
}

/// The word timings out of one `audio.metadata` body.
fn parse_words(body: &[u8]) -> AppResult<Vec<EdgeWord>> {
    let envelope: MetadataEnvelope = serde_json::from_slice(body)?;
    Ok(envelope
        .metadata
        .into_iter()
        .filter(|item| item.kind == "WordBoundary")
        // `Data` is absent on the service's own bookkeeping frames
        // (`SessionEnd`), which are announced through the same channel.
        .filter_map(|item| item.data)
        .map(|data| EdgeWord {
            at: data.offset as f64 / TICKS_PER_SECOND,
            // Offsets are honest inside a single turn: the drift the service's
            // own client compensates for only accumulates across turns, and one
            // sentence is one turn here.
            text: unescape(&data.text.text),
        })
        .collect())
}

#[derive(Deserialize)]
struct MetadataEnvelope {
    #[serde(rename = "Metadata", default)]
    metadata: Vec<MetadataItem>,
}

#[derive(Deserialize)]
struct MetadataItem {
    #[serde(rename = "Type")]
    kind: String,
    #[serde(rename = "Data", default)]
    data: Option<MetadataData>,
}

#[derive(Deserialize, Default)]
struct MetadataData {
    #[serde(rename = "Offset", default)]
    offset: u64,
    #[serde(rename = "text", default)]
    text: MetadataWord,
}

#[derive(Deserialize, Default)]
struct MetadataWord {
    #[serde(rename = "Text", default)]
    text: String,
}

#[derive(Deserialize)]
struct RawVoice {
    #[serde(rename = "ShortName")]
    short_name: String,
    #[serde(rename = "Locale")]
    locale: String,
    /// Absent on a voice the service has not tagged; `default` keeps one odd
    /// entry from failing the whole list.
    #[serde(rename = "Gender", default)]
    gender: String,
    #[serde(rename = "VoiceTag", default)]
    tag: RawTag,
}

#[derive(Deserialize, Default)]
struct RawTag {
    #[serde(rename = "ContentCategories", default)]
    categories: Vec<String>,
}

/// One rustls config for every Edge connection.
///
/// The socket itself is still new per utterance (see [`turn`]), but building
/// a fresh default connector per turn also threw away rustls's in-memory
/// session store: every chunk paid a full TLS handshake. Sharing this config
/// keeps that store alive, so later connections resume the session instead.
fn edge_tls_config() -> AppResult<Arc<rustls::ClientConfig>> {
    static CONFIG: OnceLock<Result<Arc<rustls::ClientConfig>, String>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            // reqwest 0.13 turns on rustls's `aws_lc_rs` provider while
            // tokio-tungstenite's TLS keeps `ring` enabled; with both features
            // on, rustls refuses to guess and `ClientConfig::builder()` panics
            // before the socket is ever used — debug builds lose the invoke
            // silently (the renderer waits forever on a promise that is never
            // answered), release builds abort the process. Pin the default
            // once; a second call is a no-op error we ignore. aws-lc-rs is the
            // maintained provider: ring's was deprecated in rustls 0.23.48 for
            // having no post-quantum key exchange.
            let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
            let rustls_native_certs::CertificateResult { certs, errors, .. } =
                rustls_native_certs::load_native_certs();
            if !errors.is_empty() {
                tracing::warn!(?errors, "系统根证书加载有错误，Edge TLS 使用其余可用证书");
            }
            if certs.is_empty() {
                return Err("系统根证书为空，无法连接 Edge 语音服务".into());
            }
            let mut roots = rustls::RootCertStore::empty();
            let (added, ignored) = roots.add_parsable_certificates(certs);
            tracing::debug!(added, ignored, "Edge TLS 根证书已加载");
            Ok(Arc::new(
                rustls::ClientConfig::builder().with_root_certificates(roots).with_no_client_auth(),
            ))
        })
        .clone()
        .map_err(AppError::Message)
}

/// Opens the socket, trying every address the host resolves to.
///
/// `TcpStream::connect("host:port")` stops at the first address that completes a
/// TCP handshake, and an address can do that while being unusable one layer up:
/// on a network whose IPv6 route is broken the socket opens, the TLS handshake
/// is then reset, and the reader is told the connection broke without the
/// address that works ever being tried. Resolving here and running the whole
/// handshake per address is what lets that case fall through.
async fn connect() -> Result<WebSocketStream<MaybeTlsStream<TcpStream>>, Attempt> {
    let connector = Connector::Rustls(edge_tls_config().map_err(Attempt::Failed)?);
    let addresses = lookup_host((WSS_HOST, 443)).await.map_err(|err| {
        // The resolver hands out EAI_AGAIN on a congested network; waiting is
        // the answer, while a 1s retry just asks the same failing resolver.
        Attempt::Failed(AppError::Transient(format!("无法解析 Edge 语音地址：{err}")))
    })?;
    let mut last: Option<WsError> = None;
    for address in addresses {
        let stream = match TcpStream::connect(address).await {
            Ok(stream) => stream,
            Err(err) => {
                last = Some(WsError::Io(err));
                continue;
            }
        };
        match client_async_tls_with_config(
            handshake_request()?,
            stream,
            None,
            Some(connector.clone()),
        )
        .await
        {
            Ok((socket, _)) => return Ok(socket),
            // A refusal is the service answering, so another address gets the
            // same answer; let it decide whether this was a clock after all.
            Err(err @ WsError::Http(_)) => return Err(classify(err)),
            Err(err) => last = Some(err),
        }
    }
    Err(Attempt::Failed(match last {
        Some(err) => socket_error(err),
        None => AppError::Transient("Edge 语音地址没有解析到服务器".into()),
    }))
}

/// The handshake request. Rebuilt per address — `Request` is not `Clone`, and
/// the cookie is meant to be fresh per request anyway.
fn handshake_request() -> Result<WsRequest, Attempt> {
    let url = format!(
        "{WSS_URL}?TrustedClientToken={TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC={}&Sec-MS-GEC-Version=2-{CHROMIUM_VERSION}&ConnectionId={}",
        sec_ms_gec(now_seconds()),
        uuid::Uuid::new_v4().simple()
    );
    let mut request = url
        .into_client_request()
        .map_err(|err| Attempt::Failed(AppError::Message(format!("Edge 语音地址无效：{err}"))))?;
    {
        let headers = request.headers_mut();
        for (name, value) in HANDSHAKE_HEADERS {
            headers.insert(HeaderName::from_static(name), HeaderValue::from_static(value));
        }
        // The service refuses the handshake outright without this cookie, and
        // the value is only ever echoed back, so a fresh random one per request
        // is both sufficient and the least identifying thing to send.
        let cookie = HeaderValue::from_str(&format!("muid={};", muid())).map_err(|err| {
            Attempt::Failed(AppError::Message(format!("无法生成握手凭据：{err}")))
        })?;
        headers.insert(HeaderName::from_static("cookie"), cookie);
    }
    Ok(request)
}

/// One utterance on its own connection.
///
/// A warm socket can be reclaimed by the service or an intermediate proxy
/// without a close frame. The next turn then reads nothing until its timeout,
/// and a retry on that same socket waits just as long. Every request therefore
/// opens a fresh connection with a fresh `ConnectionId` and `muid` cookie (see
/// [`handshake_request`]), timed in three layers: [`CONNECT_TIMEOUT`] for the
/// handshake, the caller's `synth_timeout` for the turn, and
/// [`FRAME_IDLE_TIMEOUT`] for silence between frames. No frames are shared
/// between utterances, so a cancelled turn leaves nothing for the next one to
/// misread as its own audio.
async fn turn(text: &str, voice: &str, synth_timeout: Duration) -> Result<EdgeClip, Attempt> {
    // The two phases have their own budgets: a dead route fails in ten seconds
    // instead of masquerading as a slow synthesis, and the caller chooses how
    // long a slow synthesis gets (20s for a reader, 120s for an export).
    let mut socket = match tokio::time::timeout(CONNECT_TIMEOUT, connect()).await {
        Ok(result) => result?,
        Err(_) => return Err(Attempt::Failed(connect_timeout_error())),
    };
    match tokio::time::timeout(
        synth_timeout,
        exchange(&mut socket, text, voice, FRAME_IDLE_TIMEOUT),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => Err(Attempt::Failed(timeout_error())),
    }
}

/// One `speech.config`, one `ssml`, then read the turn to its end. A silent
/// socket is abandoned after [`FRAME_IDLE_TIMEOUT`] even when the overall
/// budget has not elapsed — a half-open connection used to sit until the end.
///
/// The turn must end on `turn.end`. A socket that closes first — the service
/// dropping an idle connection, a route that gave up — has a partial clip
/// inside it, and returning that would play half a sentence; the caller drops
/// the socket instead.
async fn exchange(
    socket: &mut WsStream,
    text: &str,
    voice: &str,
    idle_timeout: Duration,
) -> Result<EdgeClip, Attempt> {
    socket
        .send(Message::text(speech_config()))
        .await
        .map_err(|err| Attempt::Failed(socket_error(err)))?;
    socket
        .send(Message::text(ssml_frame(text, voice)))
        .await
        .map_err(|err| Attempt::Failed(socket_error(err)))?;

    let mut audio: Vec<u8> = Vec::new();
    let mut words: Vec<EdgeWord> = Vec::new();
    let mut ended = false;
    while let Some(message) = tokio::time::timeout(idle_timeout, socket.next())
        .await
        .map_err(|_| Attempt::Failed(timeout_error()))?
    {
        match message.map_err(|err| Attempt::Failed(socket_error(err)))? {
            Message::Text(raw) => {
                let (head, body) = split_frame(raw.as_bytes());
                match header_value(head, "Path") {
                    Some("audio.metadata") => words.extend(parse_words(body)?),
                    Some("turn.end") => {
                        ended = true;
                        break;
                    }
                    _ => {}
                }
            }
            Message::Binary(raw) => {
                let Some((head, payload)) = split_binary(&raw) else { continue };
                if header_value(head, "Path") == Some("audio") {
                    audio.extend_from_slice(payload);
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    if !ended {
        return Err(Attempt::Failed(AppError::Transient(
            "Edge 语音连接在合成途中断开，请重试".into(),
        )));
    }
    if audio.is_empty() {
        // A `turn.end` with zero frames is deterministic for this text+voice
        // pair (e.g. Cyrillic under a Chinese voice). Calling it "retry" wastes
        // three sockets; the export loop skips these instead.
        return Err(Attempt::Failed(AppError::EmptyAudio(
            "Edge 语音没有返回音频：该句可能含当前音色不支持的文字，请切换音色".into(),
        )));
    }
    Ok(EdgeClip { audio: STANDARD.encode(&audio), words })
}

/// A rejected handshake says which of the two failures this is: a version or
/// signature the service refuses, or a clock that has drifted. The response's
/// own `Date` is what tells them apart.
fn classify(err: WsError) -> Attempt {
    let WsError::Http(response) = &err else {
        return Attempt::Failed(socket_error(err));
    };
    // A rate limit is not a clock, and waiting is the answer to it: treating
    // one as the other spent a full second attempt on a request the service
    // had just asked us not to repeat, then showed the reader a message about
    // the handshake. It carries a `Date` like any other refusal, so it has to
    // be told apart before the clock is read out of it.
    if response.status() == StatusCode::TOO_MANY_REQUESTS {
        return Attempt::Failed(AppError::Transient("Edge 语音请求过于频繁，请稍候再试".into()));
    }
    match server_seconds(response) {
        Some(server) => Attempt::Clock(server),
        None => Attempt::Failed(refused_error()),
    }
}

/// The server's clock, out of the `Date` a refusal carries.
fn server_seconds(response: &Response<Option<Vec<u8>>>) -> Option<i64> {
    let raw = response.headers().get("date")?.to_str().ok()?;
    chrono::DateTime::parse_from_rfc2822(raw).ok().map(|at| at.timestamp())
}

fn socket_error(err: WsError) -> AppError {
    match err {
        WsError::Http(ref response) => {
            let status = response.status().as_u16();
            tracing::warn!(status, "Edge TTS handshake refused");
            AppError::Message(format!("Edge 语音握手被拒绝（HTTP {status}）"))
        }
        other => {
            // The raw tungstenite text (`os error 54`) is for the log. The
            // reader only needs to know this was a connection, not their book.
            tracing::warn!(error = %other, "Edge TTS connection failed");
            AppError::Transient("Edge 语音连接中断，请检查网络后重试".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    /// Vectors from `rany2/edge-tts` master's `drm.py` (same reference DeepRead
    /// uses). A wrong digit here means the service silently answers 403, so
    /// keep these exact rather than regenerating from our own code.
    #[test]
    fn the_signature_matches_the_reference_implementation() {
        assert_eq!(
            sec_ms_gec(1_781_443_200),
            "DA88440AF4EA9A46-9B7042D17292F8C1A6671FED853FA84E858899273A1454285105BB695913EC63"
        );
        assert_eq!(
            sec_ms_gec(1_781_443_456), // same five-minute bucket
            "DA88440AF4EA9A46-9B7042D17292F8C1A6671FED853FA84E858899273A1454285105BB695913EC63"
        );
        assert_eq!(
            sec_ms_gec(1_781_443_000), // previous bucket
            "7F271A6F06A973FB-A4350DF85A5D71D8C015C82A10C3CD6397171FB4620763DD03D8E67CFE9CF5A2"
        );
        assert_eq!(
            sec_ms_gec(1_000_000_000),
            "5E9153719FADA922-14D2A75113EC5862E17303287DCDB197E3A671DF9FCC53C100D6B27928384B98"
        );
        assert_eq!(
            sec_ms_gec(0),
            "52BC7A17B50DFEC9-28C4394775C8751CD2F6859C030C06DB1489ACAB3B3A7651831FC26895177ED6"
        );
    }

    #[test]
    fn the_token_is_a_16_plus_64_hex_v2_pair() {
        let token = sec_ms_gec(1_700_000_100);
        assert_eq!(token.len(), 81);
        let (cs64, sha) = token.split_once('-').expect("v2 token carries a dash");
        assert_eq!(cs64.len(), 16);
        assert_eq!(sha.len(), 64);
        assert!(token.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '-'));
    }

    #[test]
    fn the_signature_only_changes_every_five_minutes() {
        assert_eq!(sec_ms_gec(1_757_567_220), sec_ms_gec(1_757_567_399));
        assert_ne!(sec_ms_gec(1_757_567_399), sec_ms_gec(1_757_567_400));
    }

    #[test]
    fn the_clock_correction_is_read_from_a_real_rejection_header() {
        // Captured verbatim from a live refusal.
        let raw = "Fri, 11 Sep 2026 04:56:00 GMT";
        let parsed = chrono::DateTime::parse_from_rfc2822(raw).expect("RFC 2822 with GMT");
        assert_eq!(parsed.timestamp(), 1_789_102_560);
    }

    #[test]
    fn a_rate_limit_is_not_a_clock() {
        // A 429 carries a `Date` like every other refusal, so reading the clock
        // first is what turned it into a pointless second attempt. It must be
        // told apart before that read — measured against the live service,
        // which answers a burst of connections with one.
        let response = Response::builder()
            .status(429)
            .header("date", "Tue, 13 Oct 2026 09:00:00 GMT")
            .body(None)
            .expect("response");
        match classify(WsError::Http(Box::new(response))) {
            Attempt::Failed(AppError::Transient(text)) => {
                assert!(text.contains("频繁"), "{text}");
            }
            other => panic!("429 不能被当成别的：{other:?}"),
        }
    }

    #[test]
    fn a_dropped_connection_is_retried_with_a_backoff() {
        let calls = AtomicUsize::new(0);
        let clip = tauri::async_runtime::block_on(speak_with(|| {
            let at = calls.fetch_add(1, Ordering::Relaxed);
            async move {
                if at < 2 {
                    Err(Attempt::Failed(AppError::Transient(
                        "Edge 语音连接中断，请检查网络后重试".into(),
                    )))
                } else {
                    Ok(EdgeClip { audio: "QUJD".into(), words: vec![] })
                }
            }
        }))
        .expect("第三次连接应该成功");
        assert_eq!(calls.load(Ordering::Relaxed), 3);
        assert_eq!(clip.audio, "QUJD");
    }

    #[test]
    fn a_clock_correction_does_not_spend_the_network_retries() {
        let calls = AtomicUsize::new(0);
        let clip = tauri::async_runtime::block_on(speak_with(|| {
            let at = calls.fetch_add(1, Ordering::Relaxed);
            async move {
                match at {
                    0 => Err(Attempt::Clock(local_seconds() + 10)),
                    1 | 2 => Err(Attempt::Failed(AppError::Transient("连接中断".into()))),
                    _ => Ok(EdgeClip { audio: "QUJD".into(), words: vec![] }),
                }
            }
        }))
        .expect("时钟纠正后仍应有两次网络重试");
        assert_eq!(calls.load(Ordering::Relaxed), 4);
        assert_eq!(clip.audio, "QUJD");
    }

    #[test]
    fn a_stalled_sentence_is_not_retried_by_the_reader() {
        let calls = AtomicUsize::new(0);
        let result = tauri::async_runtime::block_on(speak_with(|| {
            calls.fetch_add(1, Ordering::Relaxed);
            async { Err(Attempt::Failed(timeout_error())) }
        }));
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        assert!(matches!(result, Err(AppError::Timeout(_))));
    }

    #[test]
    fn reading_has_a_shorter_budget_than_export_and_a_frame_idle_floor() {
        assert!(FRAME_IDLE_TIMEOUT < READER_SYNTH_TIMEOUT);
        assert!(READER_SYNTH_TIMEOUT < SYNTH_TIMEOUT);
        assert!(timeout_error().is_timeout());
        assert!(!timeout_error().is_transient());
    }

    #[test]
    fn exhausted_transient_retries_are_reported_once() {
        let calls = AtomicUsize::new(0);
        let result = tauri::async_runtime::block_on(speak_with(|| {
            calls.fetch_add(1, Ordering::Relaxed);
            async { Err(Attempt::Failed(AppError::Transient("连接中断".into()))) }
        }));
        assert_eq!(calls.load(Ordering::Relaxed), READER_RETRY_BACKOFF.len() + 1);
        assert!(matches!(result, Err(AppError::Transient(_))));
    }

    #[test]
    fn the_export_policy_still_retries_only_once() {
        let calls = AtomicUsize::new(0);
        let result = tauri::async_runtime::block_on(speak_once_with(|| {
            calls.fetch_add(1, Ordering::Relaxed);
            async { Err(Attempt::Failed(AppError::Transient("连接中断".into()))) }
        }));
        assert_eq!(calls.load(Ordering::Relaxed), 2);
        assert!(matches!(result, Err(AppError::Transient(_))));
    }

    #[test]
    fn an_ordinary_failure_is_not_retried() {
        let calls = AtomicUsize::new(0);
        let result = tauri::async_runtime::block_on(speak_with(|| {
            calls.fetch_add(1, Ordering::Relaxed);
            async { Err(Attempt::Failed(AppError::InvalidArgument("坏请求".into()))) }
        }));
        assert!(result.is_err());
        assert_eq!(calls.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn book_text_cannot_break_out_of_the_ssml() {
        let markup = ssml("Tom & <Jerry>", "zh-CN-YunjianNeural");
        assert!(markup.contains("Tom &amp; &lt;Jerry&gt;"), "{markup}");
        assert_eq!(markup.matches("<voice").count(), 1);
        assert!(markup.starts_with("<speak version='1.0'"));
        // The reader's speed is applied to the samples, so the markup must not
        // carry one: a clip has to be the same clip at every speed.
        assert!(!markup.contains("rate="), "{markup}");
    }

    #[test]
    fn a_custom_voice_is_only_offered_when_an_address_is_configured() {
        let mut config = AiConfig::default();
        assert!(custom_voice(&config).is_none(), "未配置时不占 picker 的位置");
        config.tts_base_url = "https://tts.example.com/v1".into();
        config.tts_voice = "nova".into();
        let voice = custom_voice(&config).expect("custom voice");
        assert_eq!(voice.short_name, CUSTOM_VOICE_ID);
        assert_eq!(voice.categories, "nova", "picker 要说出实际音色名");
        assert_eq!(voice.locale, "custom", "不能混进真实语言分组");
    }

    #[test]
    fn a_custom_voice_needs_no_network_to_reject_bad_input() {
        let config = AiConfig::default();
        let invalid = tauri::async_runtime::block_on(speak_custom("你好", &config));
        assert!(invalid.is_err(), "空地址必须当场报错，而不是发出一个请求");
        let config =
            AiConfig { tts_base_url: "https://tts.example.com/v1".into(), ..AiConfig::default() };
        let incomplete = tauri::async_runtime::block_on(speak_custom("你好", &config));
        assert!(incomplete.is_err(), "缺模型与音色必须当场报错");
    }

    #[test]
    fn a_voice_id_is_checked_before_it_reaches_the_markup() {
        assert!(check_voice("zh-CN-YunjianNeural").is_ok());
        assert!(check_voice("en-US-EmmaMultilingualNeural").is_ok());
        assert!(check_voice("zh-CN-x'><script>").is_err(), "引号必须被拒绝");
        assert!(check_voice("").is_err());
        assert!(check_voice(&"a".repeat(65)).is_err());
    }

    #[test]
    fn frame_headers_are_read_without_the_body_confusing_them() {
        let (head, body) = split_frame(b"Path:audio.metadata\r\nX-Foo:1\r\n\r\n{\"Metadata\":[]}");
        assert_eq!(header_value(head, "Path"), Some("audio.metadata"));
        assert_eq!(header_value(head, "path"), Some("audio.metadata"), "大小写不敏感");
        assert_eq!(body, b"{\"Metadata\":[]}");
    }

    #[test]
    fn a_binary_frame_is_split_at_its_declared_length() {
        let head = b"Path:audio\r\nContent-Type:audio/mpeg";
        let mut raw = (head.len() as u16).to_be_bytes().to_vec();
        raw.extend_from_slice(head);
        raw.extend_from_slice(b"\xff\xfb\x90\x00");
        let (head, payload) = split_binary(&raw).expect("frame");
        assert_eq!(header_value(head, "Path"), Some("audio"));
        assert_eq!(payload, b"\xff\xfb\x90\x00");
    }

    #[test]
    fn word_boundaries_become_seconds() {
        let body = r#"{"Metadata":[{"Type":"WordBoundary","Data":{"Offset":0,"Duration":3000000,"text":{"Text":"你好","Length":2}}},{"Type":"WordBoundary","Data":{"Offset":21375000,"Duration":4000000,"text":{"Text":"一次","Length":2}}},{"Type":"SessionEnd","Data":{}}]}"#;
        let words = parse_words(body.as_bytes()).expect("parse");
        assert_eq!(words.len(), 2, "SessionEnd 不是词");
        assert_eq!(words[0].at, 0.0);
        assert_eq!(words[1].text, "一次");
        assert!((words[1].at - 2.1375).abs() < 1e-9, "100ns 刻度换算成秒");
    }

    #[test]
    fn escaped_words_come_back_as_written() {
        let body = r#"{"Metadata":[{"Type":"WordBoundary","Data":{"Offset":0,"Duration":1,"text":{"Text":"a &amp; b &lt;c&gt;"}}}]}"#;
        assert_eq!(parse_words(body.as_bytes()).expect("parse")[0].text, "a & b <c>");
    }

    #[test]
    fn the_handshake_carries_everything_the_service_refuses_without() {
        let request = handshake_request().expect("request");
        let query = request.uri().query().unwrap_or_default();
        // The `speech.platform.bing.com` endpoint wants `TrustedClientToken`
        // and the v2 `2-` GEC scheme; a v1 token gets a bare 403.
        assert!(query.contains("TrustedClientToken="), "{query}");
        assert!(query.contains("Sec-MS-GEC-Version=2-"), "{query}");
        assert!(request.uri().to_string().starts_with(WSS_URL), "{query}");
        let value = |name: &str| {
            request
                .headers()
                .get(name)
                .unwrap_or_else(|| panic!("缺少 {name}"))
                .to_str()
                .expect("header")
                .to_string()
        };
        assert_eq!(value("origin"), "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold");
        assert!(value("cookie").starts_with("muid="), "{}", value("cookie"));
        assert!(value("user-agent").contains("Edg/"), "{}", value("user-agent"));
    }

    #[test]
    fn the_edge_tls_config_is_shared_so_sessions_can_resume() {
        let first = edge_tls_config().expect("config");
        let second = edge_tls_config().expect("config");
        assert!(Arc::ptr_eq(&first, &second), "同一份 ClientConfig 才能共享会话存储");
    }

    #[test]
    fn display_names_drop_the_locale_and_the_engine_suffix() {
        assert_eq!(display_name("zh-CN-YunjianNeural", "zh-CN"), "Yunjian");
        assert_eq!(display_name("zh-CN-liaoning-XiaobeiNeural", "zh-CN-liaoning"), "Xiaobei");
        assert_eq!(display_name("zh-TW-YunJheNeural", "zh-TW"), "YunJhe");
        assert_eq!(display_name("oddity", "zh-CN"), "oddity");
    }

    /// The live checks. Everything above tests this file's own arithmetic;
    /// these test that the arithmetic is still the service's arithmetic, which
    /// no offline fixture can answer — Microsoft moves the version gate.
    ///
    /// `cargo test --release edge -- --ignored --nocapture`
    ///
    /// Egress to the service goes through a shared, quota'd proxy — the
    /// address it hands back for `speech.platform.bing.com` is a placeholder,
    /// not Akamai — and it answers a third connection inside a few seconds
    /// with the same `429` a real rate limit would. Waiting is also what the
    /// reader is told to do, so the checks do it too: bounded, so a real
    /// outage fails here instead of hanging, and only for the rate limit —
    /// anything else is the answer the check came for.
    fn waiting_out_the_egress_quota<T>(
        what: &str,
        mut call: impl FnMut() -> Result<T, AppError>,
    ) -> T {
        for attempt in 1..=4 {
            match call() {
                Ok(value) => return value,
                Err(AppError::Transient(ref message)) if message.contains("频繁") => {
                    assert!(attempt < 4, "{what} 一直被限流：{message}");
                    std::thread::sleep(Duration::from_secs(2 * attempt as u64));
                }
                Err(failure) => panic!("{what}：{failure:?}"),
            }
        }
        unreachable!("循环只能以 return 或 panic 结束")
    }

    #[test]
    #[ignore = "hits the live Edge service"]
    fn the_service_still_lists_yunjian() {
        let voices =
            waiting_out_the_egress_quota("voice list", || tauri::async_runtime::block_on(voices()));
        assert!(voices.len() > 100, "只有 {} 个语音", voices.len());
        let yunjian = voices
            .iter()
            .find(|voice| voice.short_name == "zh-CN-YunjianNeural")
            .expect("Yunjian 必须还在列表里");
        assert_eq!(yunjian.name, "Yunjian");
        assert_eq!(yunjian.locale, "zh-CN");
    }

    #[test]
    #[ignore = "hits the live Edge service"]
    fn the_service_still_returns_audio_and_word_timings() {
        let clip = waiting_out_the_egress_quota("clip", || {
            tauri::async_runtime::block_on(speak(
                "你好，这是 方册 的语音引擎测试。",
                "zh-CN-YunjianNeural",
            ))
        });
        assert!(clip.audio.len() > 1_000, "音频太短：{}", clip.audio.len());
        assert!(!clip.words.is_empty(), "没有词边界");
        assert!(
            clip.words.windows(2).all(|pair| pair[0].at <= pair[1].at),
            "词边界必须按时间递增：{:?}",
            clip.words
        );
        let first = &clip.words[0];
        assert!(first.at < 0.5, "第一个词不该在 {}s 之后", first.at);
    }

    /// Two consecutive utterances, proven against the service rather than
    /// against a fixture: each opens its own handshake, and the second clip is
    /// the second sentence's audio rather than frames left over from the first.
    #[test]
    #[ignore = "hits the live Edge service"]
    fn consecutive_utterances_each_get_their_own_audio() {
        let first = waiting_out_the_egress_quota("first clip", || {
            tauri::async_runtime::block_on(speak(
                "第一句话，用来验证一条新连接。",
                "zh-CN-YunjianNeural",
            ))
        });
        let second = waiting_out_the_egress_quota("second clip", || {
            tauri::async_runtime::block_on(speak(
                "第二句话，用自己的连接合成。",
                "zh-CN-YunjianNeural",
            ))
        });
        assert!(first.audio.len() > 1_000, "第一句音频太短：{}", first.audio.len());
        assert!(second.audio.len() > 1_000, "第二句音频太短：{}", second.audio.len());
        assert_ne!(first.audio, second.audio, "第二句必须是它自己的音频");
    }
}
