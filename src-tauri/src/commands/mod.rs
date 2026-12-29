//! IPC command handlers, grouped by domain: `system.*`, `book.*`, `reader.*`,
//! `annotation.*`, `search.*`, `pack.*`, `notes.*`, `ai.*`, `rag.*`, `graph.*`,
//! `source.*`, `sync.*`, `tts.*`, `tag.*`, `clippings.*`, `dictionary.*`,
//! `summary.*`, `backup.*`, `webview.*`, `mini_bar.*`.

pub mod ai;
pub mod annotation;
pub mod backup;
pub mod book;
pub mod bookmark;
pub mod calibre;
pub mod cleanup;
pub mod clippings;
pub mod conversation;
pub mod covers;
pub mod dictionary;
pub mod export;
pub mod font;
pub mod glossary;
pub mod graph;
pub mod kindle;
pub mod lookup;
pub mod metadata;
pub mod mini_bar;
pub mod notes_draft;
pub mod notes_recap;
pub mod ocr;
pub mod ops;
pub mod rag;
pub mod reader;
pub mod search;
pub mod source;
pub mod stats;
pub mod summary;
pub mod sync;
pub mod system;
pub mod tag;
pub mod tts;
pub mod webview;
