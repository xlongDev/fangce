//! AI 版权页提取：读书的前几页，抽出出版社、出版年、ISBN 与简介。
//!
//! 这是**抽取**不是**回忆**：模型只看这本书自己的前几页文字（版权页、扉页、
//! 内容提要），原文没有的字段就留空，并附一段原文摘录供读者核对。目录查不到
//! 的中文书（合集、小众 PDF）常能在版权页找到这些信息。
//!
//! 和 `cleanup` 一样只有一道信任边界：模型回答经 [`parse`] 归一化，年份、
//! ISBN 不合法的字段直接丢掉。写库不在这里——结果只填进编辑信息表单，读者
//! 点「保存」才落盘。

use serde::{Deserialize, Serialize};

use crate::ai::AiConfig;
use crate::ai::chat::{self, ChatMessage, Role, StreamEvent};
use crate::db::Library;
use crate::error::{AppError, AppResult};
use crate::library::metadata::normalize_isbn;
use crate::library::repository::BookSummary;

/// 读开头几节。版权页通常在封面、扉页之后，EPUB 里就是前两三个 spine 节，
/// PDF 里就是前几页。
pub const FRONT_CHAPTERS: usize = 8;
/// 送进提示词的最大字符数。版权页只有一两百字，整本书不该为它付钱。
pub const FRONT_CHARS: usize = 6000;
/// 与表单上限对齐（`BookMetaDialog.tsx` 的 `LIMITS`）。
const PUBLISHER_CHARS: usize = 200;
const DESCRIPTION_CHARS: usize = 4000;
const EVIDENCE_CHARS: usize = 240;
const ISBN_CHARS: usize = 20;
/// 四位年份的合理范围；超出这个区间的多半是模型把编号、日期当成了出版年。
const YEAR_MIN: i32 = 1000;
const YEAR_MAX: i32 = 2100;

pub const PROMPT: &str = "\
下面是一本书开头几页（版权页、扉页、目录等）的文字。请只根据这些原文，提取这本书的出版信息。

规则：
- 只抄原文里明确写着的内容；原文没有的字段留空字符串，不要凭记忆补充、不要猜测、不要翻译。
- publisher：出版社（出版单位）全称，不要带「出版社：」之类的标签。
- publishedYear：出版年，只写四位数字（如 2018）；原文写「2018 年 3 月」也取 2018。
- isbn：原文里的 ISBN，保留原文写法即可，不要自己编。
- description：只有原文里出现了本书的内容简介、内容提要或封底介绍时才照抄原文；没有就留空；\
不要摘作者简介，不要自己写简介。
- evidence：从原文里摘一小段能证明这些字段的原句（不超过 120 字），原样摘抄。

只输出一个 JSON 对象，不要代码块，不要解释，不要开场白。形如：\
{\"publisher\":\"\",\"publishedYear\":\"\",\"isbn\":\"\",\"description\":\"\",\"evidence\":\"\"}。";

/// 一条提取建议。`None` 表示原文里没有这个字段，表单保持原值。
#[derive(specta::Type, Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImprintSuggestion {
    pub book_id: String,
    pub publisher: Option<String>,
    pub published_year: Option<i32>,
    pub isbn: Option<String>,
    pub description: Option<String>,
    /// 原文摘录，供读者核对（「原文依据」）。
    pub evidence: String,
}

/// 开头几节的文字，按章拼接、限制总长度。扫描件（PDF 页面没有文本层）
/// 会得到空字符串——由调用方报一句可读的话。
pub fn front_matter(library: &Library, book_id: &str) -> AppResult<String> {
    let chapters = crate::library::chapters::ensure_text(library, book_id)?;
    let mut out = String::new();
    let mut budget = FRONT_CHARS;
    for meta in chapters.iter().take(FRONT_CHAPTERS) {
        if budget == 0 {
            break;
        }
        let Some(content) =
            library.with(|conn| crate::library::chapters::content(conn, book_id, meta.idx))?
        else {
            continue;
        };
        let text = content.paragraphs.join("\n");
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        let title = content.title.trim();
        let label = if title.is_empty() {
            format!("第 {} 节", meta.idx + 1)
        } else {
            format!("第 {} 节 · {title}", meta.idx + 1)
        };
        let block = format!("【{label}】\n{text}\n\n");
        // 按字符截断，不能按字节切（中文 3 字节）。
        for ch in block.chars() {
            if budget == 0 {
                break;
            }
            out.push(ch);
            budget -= 1;
        }
    }
    Ok(out.trim().to_string())
}

/// 一本书的前几页文字，加上要提取的字段说明。
pub fn prompt_for(book: &BookSummary, excerpt: &str) -> String {
    format!("{PROMPT}\n\n--- 书名 ---\n{}\n\n--- 书的前几页 ---\n{excerpt}", book.title)
}

/// Trim + hard cap by characters.
fn clip(text: &str, max: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max {
        return trimmed.to_string();
    }
    trimmed.chars().take(max).collect::<String>().trim_end().to_string()
}

/// Single-line version: newlines and runs of spaces collapsed.
fn clip_line(text: &str, max: usize) -> String {
    let one: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    clip(&one, max)
}

fn non_empty(text: String) -> Option<String> {
    (!text.is_empty()).then_some(text)
}

/// 模型偶尔用「未知」「不详」这类词表示没有——那不是出版信息。
fn is_placeholder(text: &str) -> bool {
    matches!(
        text.to_ascii_lowercase().as_str(),
        "未知" | "不详" | "无" | "none" | "null" | "n/a" | "na" | "unknown" | "-" | "—" | "–"
    )
}

fn field_value(text: String) -> Option<String> {
    non_empty(text).filter(|value| !is_placeholder(value))
}

/// ISBN-10/13 的校验位。目录数据里的 ISBN 来自权威页面，不必再验；这里是
/// 模型从版式里抄的，错一位就查不到书，校验位能挡住大部分抄错。
fn isbn_checksum_ok(isbn: &str) -> bool {
    let chars: Vec<char> = isbn.chars().collect();
    match chars.len() {
        10 => {
            let mut sum = 0u32;
            for (i, ch) in chars.iter().enumerate() {
                let value = match ch {
                    'X' if i == 9 => 10,
                    c if c.is_ascii_digit() => c.to_digit(10).unwrap_or(0),
                    _ => return false,
                };
                sum += value * (10 - i as u32);
            }
            sum.is_multiple_of(11)
        }
        13 => {
            let mut sum = 0u32;
            for (i, ch) in chars.iter().enumerate() {
                let Some(value) = ch.to_digit(10) else { return false };
                sum += value * if i % 2 == 0 { 1 } else { 3 };
            }
            sum.is_multiple_of(10)
        }
        _ => false,
    }
}

/// 从「2018年3月」「2018-03」这类写法里取四位年份；只认完整的一段数字。
fn parse_year(raw: &str) -> Option<i32> {
    let digits: Vec<char> = raw.chars().collect();
    let mut i = 0;
    while i + 4 <= digits.len() {
        let window = &digits[i..i + 4];
        let before_ok = i == 0 || !digits[i - 1].is_ascii_digit();
        let after_ok = i + 4 == digits.len() || !digits[i + 4].is_ascii_digit();
        if before_ok
            && after_ok
            && window.iter().all(char::is_ascii_digit)
            && let Ok(year) = window.iter().collect::<String>().parse::<i32>()
            && (YEAR_MIN..=YEAR_MAX).contains(&year)
        {
            return Some(year);
        }
        i += 1;
    }
    None
}

/// 模型回答 → 建议。信任边界：文本是生成的，可能带代码块、开场白，年份、
/// ISBN 也可能是错的——这里逐项归一化，不合法的字段直接丢掉。
pub fn parse(text: &str, book_id: &str) -> Option<ImprintSuggestion> {
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    if end <= start {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(&text[start..=end]).ok()?;
    if !value.is_object() {
        return None;
    }
    let field = |key: &str| -> String {
        match value.get(key) {
            Some(serde_json::Value::String(s)) => s.trim().to_string(),
            Some(serde_json::Value::Number(n)) => n.to_string(),
            _ => String::new(),
        }
    };
    let publisher = field_value(clip_line(&field("publisher"), PUBLISHER_CHARS));
    let published_year = parse_year(&field("publishedYear"));
    let isbn = normalize_isbn(&field("isbn"))
        .filter(|value| value.chars().count() <= ISBN_CHARS && isbn_checksum_ok(value));
    let description = field_value(clip(&field("description"), DESCRIPTION_CHARS));
    let evidence = clip_line(&field("evidence"), EVIDENCE_CHARS);
    Some(ImprintSuggestion {
        book_id: book_id.to_string(),
        publisher,
        published_year,
        isbn,
        description,
        evidence,
    })
}

/// 读前几页、问模型、归一化。只返回建议，不写库。
pub async fn extract(
    client: &reqwest::Client,
    config: &AiConfig,
    book: &BookSummary,
    excerpt: &str,
) -> AppResult<ImprintSuggestion> {
    let mut text = String::new();
    chat::stream_chat(
        client,
        config,
        vec![ChatMessage::new(Role::User, prompt_for(book, excerpt))],
        None,
        &mut |event| {
            if let StreamEvent::Delta(delta) = event {
                text.push_str(&delta);
            }
            true
        },
    )
    .await?;

    if text.trim().is_empty() {
        return Err(AppError::Message("模型没有返回提取结果".into()));
    }
    if crate::library::summary::looks_like_refusal(&text) {
        return Err(AppError::Message(
            "模型回答的不是提取结果，换一个更擅长照格式输出的模型再试".into(),
        ));
    }
    parse(&text, &book.id)
        .ok_or_else(|| AppError::Message("模型没有按格式回答，换一个模型或再试一次".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn suggestion(book_id: &str) -> ImprintSuggestion {
        ImprintSuggestion {
            book_id: book_id.to_string(),
            publisher: None,
            published_year: None,
            isbn: None,
            description: None,
            evidence: String::new(),
        }
    }

    #[test]
    fn a_fenced_answer_is_parsed_and_fields_are_normalised() {
        let text = "好的：\n```json\n{\"publisher\":\" 人民邮电出版社 \",\"publishedYear\":\"2018年3月\",\
                    \"isbn\":\"978-7-121-10610-1\",\"description\":\"一本讲编码的书。\",\
                    \"evidence\":\"人民邮电出版社 2018 年 3 月第 1 版\"}\n```";
        let found = parse(text, "b1").expect("parsed");
        assert_eq!(found.book_id, "b1");
        assert_eq!(found.publisher.as_deref(), Some("人民邮电出版社"));
        assert_eq!(found.published_year, Some(2018));
        assert_eq!(found.isbn.as_deref(), Some("9787121106101"));
        assert_eq!(found.description.as_deref(), Some("一本讲编码的书。"));
        assert!(found.evidence.contains("人民邮电出版社"));
    }

    #[test]
    fn a_numeric_year_is_accepted_and_a_bad_isbn_or_year_is_dropped() {
        // 数字年份、坏 ISBN 校验位、离谱年份：只有对的留下来。
        let found = parse(
            r#"{"publisher":"","publishedYear":2018,"isbn":"9787121106102","description":"","evidence":""}"#,
            "b1",
        )
        .expect("parsed");
        assert_eq!(found.published_year, Some(2018));
        assert_eq!(found.isbn, None, "校验位不对的 ISBN 不写进表单");
        assert_eq!(found.publisher, None);

        let ten = parse(r#"{"isbn":"0-306-40615-2"}"#, "b1").expect("parsed");
        assert_eq!(ten.isbn.as_deref(), Some("0306406152"), "ISBN-10 也能认");

        let out_of_range = parse(r#"{"publishedYear":"18180"}"#, "b1").expect("parsed");
        assert_eq!(out_of_range.published_year, None);
        let missing = parse(r#"{"publishedYear":"","isbn":"无","publisher":"未知"}"#, "b1");
        let missing = missing.expect("parsed");
        assert_eq!(missing.published_year, None);
        assert_eq!(missing.publisher, None, "「未知」不算出版社");
        assert!(parse(r#"{"isbn":"无"}"#, "b1").expect("parsed").isbn.is_none());
    }

    #[test]
    fn nothing_found_is_an_empty_suggestion_not_a_guess() {
        let found = parse(
            r#"{"publisher":"","publishedYear":"","isbn":"","description":"","evidence":""}"#,
            "b1",
        )
        .expect("parsed");
        assert_eq!(found, suggestion("b1"), "四个字段都没提取到就是空建议");
        // 不是 JSON 的回答（拒绝、散文）不算建议。
        assert!(parse("抱歉，这段文字里没有出版信息。", "b1").is_none());
        assert!(parse("[1,2,3]", "b1").is_none());
    }

    #[test]
    fn the_prompt_carries_the_title_and_the_front_matter() {
        let book = book();
        let prompt =
            prompt_for(&book, "【第 2 节 · 版权信息】\n人民邮电出版社 2018 年 3 月第 1 版");
        assert!(prompt.contains("书名 ---\n编码"), "{prompt}");
        assert!(prompt.contains("人民邮电出版社 2018 年 3 月第 1 版"), "{prompt}");
        assert!(prompt.contains("只抄原文里明确写着的内容"), "{prompt}");
    }

    #[test]
    fn front_matter_reads_only_the_opening_chapters_and_caps_the_length() {
        let store = Store::new("imprint-front");
        store
            .library
            .with_tx(|tx| {
                tx.execute(
                    "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, \
                     file_size, added_at, updated_at) VALUES \
                     ('b1', '编码', '编码', 'txt', 'h1', 'p1', 1, 1, 1)",
                    [],
                )?;
                Ok(())
            })
            .expect("seed");
        let add = |idx: i64, title: &str, content: &str| {
            store
                .library
                .with_tx(|tx| {
                    tx.execute(
                        "INSERT INTO chapters (book_id, idx, title, content, chars) \
                         VALUES ('b1', ?1, ?2, ?3, ?4)",
                        params![idx, title, content, content.chars().count() as i64],
                    )?;
                    Ok(())
                })
                .expect("chapter");
        };
        add(0, "封面", "\u{FFFC}cover.jpeg");
        add(1, "版权信息", "人民邮电出版社 2018 年 3 月第 1 版 ISBN 978-7-121-10610-1");
        add(2, "目录", "   ");
        for idx in 3..12 {
            add(idx, &format!("第 {idx} 章"), &"正文".repeat(200));
        }

        let text = front_matter(&store.library, "b1").expect("front");
        assert!(text.contains("版权信息"), "{text}");
        assert!(text.contains("人民邮电出版社 2018 年 3 月第 1 版"), "{text}");
        assert!(text.contains("第 7 章"), "前 8 节都该读到：{text}");
        assert!(!text.contains("第 8 章"), "第 9 节起不再读：{text}");
        assert!(text.chars().count() <= FRONT_CHARS, "总长有上限");

        // 全部空白（扫描件）：得到空字符串，由调用方报错。
        store
            .library
            .with_tx(|tx| {
                tx.execute("DELETE FROM chapters WHERE book_id = 'b1'", [])?;
                tx.execute(
                    "INSERT INTO chapters (book_id, idx, title, content, chars) \
                     VALUES ('b1', 0, '第 1 页', '', 0)",
                    [],
                )?;
                Ok(())
            })
            .expect("blank");
        assert_eq!(front_matter(&store.library, "b1").expect("front"), "");
    }

    fn book() -> BookSummary {
        let store = Store::new("imprint-book");
        store
            .library
            .with_tx(|tx| {
                tx.execute(
                    "INSERT INTO books (id, title, sort_title, format, content_hash, file_path, \
                     file_size, added_at, updated_at) VALUES \
                     ('b1', '编码', '编码', 'txt', 'h1', 'p1', 1, 1, 1)",
                    [],
                )?;
                Ok(())
            })
            .expect("seed");
        store
            .library
            .with(|conn| crate::library::repository::get(conn, "b1"))
            .expect("read")
            .expect("book")
    }

    struct Store {
        dir: std::path::PathBuf,
        library: Library,
    }

    impl Store {
        fn new(tag: &str) -> Self {
            let dir = crate::document::fixture::temp_dir(tag);
            let library = Library::open(&dir).expect("open library");
            Self { dir, library }
        }
    }

    impl Drop for Store {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.dir).ok();
        }
    }
}
