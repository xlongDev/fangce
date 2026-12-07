//! One book's preferred renderings for its proper names.
//!
//! The reader owns this table: the model only suggests pairs, and applying a
//! suggestion is a separate command that logs an `ai`-sourced operation. At
//! translation time only the terms actually present in the passage (or its
//! surrounding context) are injected, so a 200-entry book does not turn every
//! selection into a 200-line prompt.

use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use crate::ai::AiConfig;
use crate::ai::chat::{self, ChatMessage, Role, StreamEvent};
use crate::error::{AppError, AppResult};

/// How many names a single suggestion run considers.
pub const MAX_TERMS: usize = 40;
/// How many pairs may reach one translation request.
const INJECT_LIMIT: usize = 20;
/// Character budget for one injected set, including the separators.
const INJECT_CHARS: usize = 800;
/// A rendering longer than this is a sentence, not a name.
const TARGET_CHARS: usize = 40;

#[derive(specta::Type, Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlossaryTerm {
    pub source: String,
    pub target: String,
}

/// A name the graph extractor already found. Held privately: suggestion output
/// is accepted only when its `source` is one of these, so the model cannot
/// invent terminology the book never used.
#[derive(Debug, Clone)]
pub struct Candidate {
    name: String,
    kind: String,
    mentions: usize,
}

pub const PROMPT: &str = "\
下面是一本书里抽出的专名（人物、地点、组织、物品、概念）。请给出它们译成简体中文时推荐采用的译名。\
候选里已经是中文的，译名就填原样；拿不准的跳过，不要编造候选之外的名字。\
只输出一个 JSON 数组，不要代码块、解释或开场白。\
每一项形如 {\"source\":\"<把候选名字原样抄过来>\",\"target\":\"<中文译名>\"}。";

pub fn list(conn: &Connection, book_id: &str) -> AppResult<Vec<GlossaryTerm>> {
    let mut stmt = conn.prepare(
        "SELECT source, target FROM translation_terms WHERE book_id = ?1 ORDER BY source",
    )?;
    let mut rows = stmt.query(params![book_id])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        out.push(GlossaryTerm { source: row.get(0)?, target: row.get(1)? });
    }
    Ok(out)
}

pub fn candidates(conn: &Connection, book_id: &str) -> AppResult<Vec<Candidate>> {
    let mut stmt = conn.prepare(
        "SELECT name, kind, mentions FROM entities
          WHERE book_id = ?1 ORDER BY mentions DESC, name LIMIT ?2",
    )?;
    let mut rows = stmt.query(params![book_id, MAX_TERMS as i64])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        out.push(Candidate {
            name: row.get(0)?,
            kind: row.get(1)?,
            mentions: row.get::<_, i64>(2)? as usize,
        });
    }
    Ok(out)
}

pub fn prompt_for(rows: &[Candidate]) -> String {
    let mut out = String::from(PROMPT);
    out.push_str("\n\n--- 候选专名 ---\n");
    for (index, row) in rows.iter().enumerate() {
        out.push_str(&format!(
            "{}. {}（{}，出现 {} 次）\n",
            index + 1,
            row.name,
            row.kind,
            row.mentions
        ));
    }
    out
}

#[derive(Deserialize)]
struct RawTerm {
    #[serde(default, alias = "name", alias = "term")]
    source: String,
    #[serde(default, alias = "translation", alias = "zh")]
    target: String,
}

/// An array, an array wrapped in `{"terms":[…]}`, or a lone object are the
/// shapes models actually answer with. Anything outside the outermost pair of
/// brackets/braces — a fence, an apology — is dropped.
fn raw_terms(text: &str) -> Vec<RawTerm> {
    if let (Some(start), Some(end)) = (text.find('['), text.rfind(']'))
        && end > start
        && let Ok(list) = serde_json::from_str::<Vec<RawTerm>>(&text[start..=end])
    {
        return list;
    }
    let (Some(start), Some(end)) = (text.find('{'), text.rfind('}')) else {
        return Vec::new();
    };
    if end <= start {
        return Vec::new();
    }
    serde_json::from_str::<RawTerm>(&text[start..=end]).map(|one| vec![one]).unwrap_or_default()
}

/// Keeps only pairs whose source is a name the graph actually found. Called
/// with the candidate list from the same run; nothing is written here.
fn parse(text: &str, rows: &[Candidate]) -> Vec<GlossaryTerm> {
    let mut out = Vec::new();
    for raw in raw_terms(text) {
        let source = raw.source.trim();
        let target = raw.target.trim();
        if source.is_empty() || target.is_empty() {
            continue;
        }
        if !rows.iter().any(|row| row.name == source) {
            continue;
        }
        let target: String = target.chars().take(TARGET_CHARS).collect();
        if !out.iter().any(|term: &GlossaryTerm| term.source == source) {
            out.push(GlossaryTerm { source: source.to_string(), target });
        }
    }
    out
}

/// Asks the model for renderings. Returns suggestions only — applying them is
/// a separate command the reader triggers, which is where the write and its
/// operation log happen.
pub async fn suggest(
    client: &reqwest::Client,
    config: &AiConfig,
    rows: &[Candidate],
) -> AppResult<Vec<GlossaryTerm>> {
    let mut text = String::new();
    chat::stream_chat(
        client,
        config,
        vec![ChatMessage::new(Role::User, prompt_for(rows))],
        None,
        &mut |event| {
            if let StreamEvent::Delta(delta) = event {
                text.push_str(&delta);
            }
            true
        },
    )
    .await?;
    if crate::library::summary::looks_like_refusal(&text) {
        return Err(AppError::Message("模型没有给出译名，换一个模型再试".into()));
    }
    let found = parse(&text, rows);
    if found.is_empty() {
        return Err(AppError::Message("模型没有按译名表的格式回答，再试一次".into()));
    }
    Ok(found)
}

/// Inserts or replaces pairs. The caller owns the transaction so the write and
/// its operation log commit together.
pub fn save(conn: &Connection, book_id: &str, terms: &[GlossaryTerm]) -> AppResult<usize> {
    let mut written = 0;
    for term in terms {
        let source = term.source.trim();
        let target: String = term.target.trim().chars().take(TARGET_CHARS).collect();
        if source.is_empty() || target.is_empty() {
            continue;
        }
        conn.execute(
            "INSERT INTO translation_terms (book_id, source, target) VALUES (?1, ?2, ?3)
             ON CONFLICT (book_id, source) DO UPDATE SET target = excluded.target",
            params![book_id, source, target],
        )?;
        written += 1;
    }
    Ok(written)
}

pub fn remove(conn: &Connection, book_id: &str, source: &str) -> AppResult<()> {
    conn.execute(
        "DELETE FROM translation_terms WHERE book_id = ?1 AND source = ?2",
        params![book_id, source.trim()],
    )?;
    Ok(())
}

/// Only pairs that occur in the passage or its context are worth sending.
/// Longer source names win, so a short name inside a long one cannot shadow it.
pub fn relevant<'a>(terms: &'a [GlossaryTerm], haystack: &str) -> Vec<&'a GlossaryTerm> {
    let mut found: Vec<&GlossaryTerm> = terms
        .iter()
        .filter(|term| !term.source.is_empty() && haystack.contains(&term.source))
        .collect();
    found.sort_by_key(|term| std::cmp::Reverse(term.source.chars().count()));
    let mut used = 0;
    let mut out = Vec::new();
    for term in found {
        let cost = term.source.chars().count() + term.target.chars().count() + 3;
        if out.len() >= INJECT_LIMIT || used + cost > INJECT_CHARS {
            break;
        }
        used += cost;
        out.push(term);
    }
    out
}

/// DeepL's `context` field is explicitly not translated and not billed. Keep
/// the instruction in English so it reads as guidance even for CJK passages.
pub fn context_line(terms: &[&GlossaryTerm]) -> String {
    if terms.is_empty() {
        return String::new();
    }
    let pairs = terms
        .iter()
        .map(|term| format!("{}={}", term.source, term.target))
        .collect::<Vec<_>>()
        .join("; ");
    format!("Keep these proper names translated consistently: {pairs}.")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn term(source: &str, target: &str) -> GlossaryTerm {
        GlossaryTerm { source: source.into(), target: target.into() }
    }

    #[test]
    fn only_names_from_the_book_survive() {
        let rows = vec![Candidate { name: "林昭".into(), kind: "人物".into(), mentions: 3 }];
        let reply = "```json\n[{\"source\":\"林昭\",\"target\":\"Lin Zhao\"},\
                     {\"source\":\"随便编的\",\"target\":\"Invented\"}]\n```";
        assert_eq!(parse(reply, &rows), vec![term("林昭", "Lin Zhao")]);
    }

    #[test]
    fn a_wrapped_array_and_an_empty_target_are_handled() {
        let rows = vec![Candidate { name: "大观园".into(), kind: "地点".into(), mentions: 1 }];
        let reply = r#"{"terms":[{"name":"大观园","translation":"Grand View Garden"},{"name":"大观园","target":""}]}"#;
        assert_eq!(parse(reply, &rows), vec![term("大观园", "Grand View Garden")]);
    }

    #[test]
    fn longer_names_win_and_misses_are_not_injected() {
        let terms = vec![term("林昭", "Lin Zhao"), term("林", "Lin"), term("别处", "Elsewhere")];
        let got = relevant(&terms, "林昭今天来了");
        assert_eq!(got, vec![&terms[0], &terms[1]]);
        let line = context_line(&got);
        assert!(line.contains("林昭=Lin Zhao"));
        assert!(!line.contains("别处"));
    }

    #[test]
    fn injection_stops_at_the_budget() {
        let terms: Vec<_> =
            (0..30).map(|i| term(&format!("名字{i:02}"), &format!("Name{i:02}"))).collect();
        let haystack = terms.iter().map(|t| t.source.as_str()).collect::<Vec<_>>().join("，");
        let got = relevant(&terms, &haystack);
        assert!(got.len() <= INJECT_LIMIT);
        assert!(context_line(&got).chars().count() <= INJECT_CHARS);
    }

    #[test]
    fn prompt_carries_the_names_and_their_kinds() {
        let rows =
            vec![Candidate { name: "孙悟空".into(), kind: "人物".into(), mentions: 12 }];
        let prompt = prompt_for(&rows);
        assert!(prompt.contains("孙悟空"));
        assert!(prompt.contains("人物"));
        assert!(prompt.contains("JSON"));
    }
}
