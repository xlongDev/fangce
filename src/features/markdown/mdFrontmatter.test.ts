/**
 * Adapted from Readest (AGPL-3.0-or-later), commit 377459ac1c786304b93ceae2b0da07963b388a14.
 * Source: apps/readest-app/src/__tests__/utils/md-frontmatter.test.ts — Copyright (c) Readest contributors.
 *
 * 方册 adaptation: `frontmatterToMetadata` returns metadata only (no cover
 * blob) because frontmatter covers are deferred in the first version (§9.5);
 * the cover cases assert the keys are ignored instead. Runs in Fangce's default
 * jsdom environment because `src/test/setup.ts` touches `window`.
 */
import { describe, it, expect } from "vitest";

import { frontmatterToMetadata, parseFrontmatter } from "@/features/markdown/mdFrontmatter";

// A 1x1 transparent GIF, small enough to keep inline.
const GIF_B64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const GIF_URI = `data:image/gif;base64,${GIF_B64}`;

const fm = (block: string, body = "# Body\n") => parseFrontmatter(`---\n${block}\n---\n${body}`);
const map = (block: string) => frontmatterToMetadata(fm(block).fields);

describe("parseFrontmatter", () => {
  it("returns the text untouched when there is no frontmatter block", () => {
    const { body, fields } = parseFrontmatter("# Title\n\ntext\n");
    expect(body).toBe("# Title\n\ntext\n");
    expect(fields).toEqual({});
  });

  it("strips the block from the body and reads scalar keys", () => {
    const { body, fields } = fm("title: Moby Dick\nauthor: Herman Melville");
    expect(body).toBe("# Body\n");
    expect(fields).toEqual({ title: "Moby Dick", author: "Herman Melville" });
  });

  it("tolerates a BOM, CRLF line endings and padded delimiters", () => {
    const { body, fields } = parseFrontmatter("\uFEFF---  \r\ntitle: A\r\n--- \r\n# Body\r\n");
    expect(fields).toEqual({ title: "A" });
    expect(body).toBe("# Body\r\n");
  });

  it("normalizes keys by case and by dropping dashes and underscores", () => {
    const { fields } = fm("ISBN: 1\nCover-Image: 2\nseries_index: 3");
    expect(fields).toEqual({ isbn: "1", coverimage: "2", seriesindex: "3" });
  });

  it("reads block lists", () => {
    const { fields } = fm("tags:\n  - fiction\n  - classics\nauthor: Melville");
    expect(fields["tags"]).toEqual(["fiction", "classics"]);
    expect(fields["author"]).toBe("Melville");
  });

  it("reads flow lists, including an empty one", () => {
    const { fields } = fm('tags: [fiction, "sea stories"]\nkeywords: []');
    expect(fields["tags"]).toEqual(["fiction", "sea stories"]);
    expect(fields["keywords"]).toEqual([]);
  });

  it("skips full-line comments and blank lines", () => {
    const { fields } = fm("# a comment\n\ntitle: A\n   # indented comment\nauthor: B");
    expect(fields).toEqual({ title: "A", author: "B" });
  });

  it("strips a trailing comment only when whitespace precedes the hash", () => {
    const { fields } = fm("title: A  # the title\ncover: http://h/i.jpg#frag");
    expect(fields["title"]).toBe("A");
    expect(fields["cover"]).toBe("http://h/i.jpg#frag");
  });

  it("strips only matched surrounding quotes", () => {
    const { fields } = fm(`title: "A Book"\nauthor: 'Jane'\nseries: don't\npublisher: "half`);
    expect(fields["title"]).toBe("A Book");
    expect(fields["author"]).toBe("Jane");
    expect(fields["series"]).toBe("don't");
    expect(fields["publisher"]).toBe('"half');
  });

  it("keeps a quoted value intact, comment marker and all", () => {
    const { fields } = fm('title: "A # B"');
    expect(fields["title"]).toBe("A # B");
  });

  it("keeps a long unwrapped data URI intact", () => {
    const { fields } = fm(`cover: ${GIF_URI}`);
    expect(fields["cover"]).toBe(GIF_URI);
  });

  it("ignores unsupported constructs instead of throwing", () => {
    const { body, fields } = fm("description: |\n  line one\n  line two\ntitle: A");
    expect(fields["title"]).toBe("A");
    expect(body).toBe("# Body\n");
  });

  it("drops keys with no value and no list items", () => {
    const { fields } = fm("title: A\npublisher:\nauthor: B");
    expect(fields).toEqual({ title: "A", author: "B" });
  });

  it("does not treat a horizontal rule mid-document as frontmatter", () => {
    const { body, fields } = parseFrontmatter("# Title\n\n---\n\ntext\n");
    expect(fields).toEqual({});
    expect(body).toBe("# Title\n\n---\n\ntext\n");
  });

  it("leaves an unterminated block alone", () => {
    const { body, fields } = parseFrontmatter("---\ntitle: A\n\n# Body\n");
    expect(fields).toEqual({});
    expect(body).toBe("---\ntitle: A\n\n# Body\n");
  });
});

describe("frontmatterToMetadata", () => {
  it("returns nothing for an empty frontmatter", () => {
    expect(frontmatterToMetadata({})).toEqual({});
  });

  it("maps every supported field", () => {
    const metadata = map(
      [
        "title: Moby Dick",
        "subtitle: The Whale",
        "author: Herman Melville",
        "isbn: 979-8985322538",
        "identifier: urn:uuid:1234",
        "language: fr",
        "publisher: Harper",
        "published: 1851-10-18",
        "description: A whale of a book",
        "tags: [fiction, classics]",
        "series: Sea Tales",
        "series_index: 2",
      ].join("\n"),
    );
    expect(metadata).toEqual({
      title: "Moby Dick",
      subtitle: "The Whale",
      author: "Herman Melville",
      isbn: "979-8985322538",
      identifier: "urn:uuid:1234",
      language: "fr",
      publisher: "Harper",
      published: "1851-10-18",
      description: "A whale of a book",
      subject: ["fiction", "classics"],
      series: "Sea Tales",
      seriesIndex: 2,
    });
  });

  it("accepts each documented key alias", () => {
    expect(map("authors: A").author).toBe("A");
    expect(map("lang: de").language).toBe("de");
    expect(map("date: 2020").published).toBe("2020");
    expect(map("pubdate: 2021").published).toBe("2021");
    expect(map("summary: s").description).toBe("s");
    expect(map("subject: [a]").subject).toEqual(["a"]);
    expect(map("keywords: [a]").subject).toEqual(["a"]);
  });

  it("keeps multiple authors as an array", () => {
    const metadata = map("author:\n  - Jane Doe\n  - John Roe");
    expect(metadata.author).toEqual(["Jane Doe", "John Roe"]);
  });

  it("drops a series index that is not a finite number", () => {
    expect(map("series_index: 1.5").seriesIndex).toBe(1.5);
    expect(map("series_index: two").seriesIndex).toBeUndefined();
  });

  it("collapses a single-item list back to a scalar for scalar-only fields", () => {
    expect(map("title:\n  - Only").title).toBe("Only");
  });

  it("wraps a scalar into an array for list-valued fields", () => {
    expect(map("tags: fiction").subject).toEqual(["fiction"]);
  });

  it("ignores blank values", () => {
    expect(map('title: ""\nauthor: "  "')).toEqual({});
  });

  it("ignores frontmatter cover keys in the first version (covers stay on the Rust side)", () => {
    const data = map(`cover: ${GIF_URI}`);
    expect("coverImageUrl" in data).toBe(false);
    expect(map("cover: https://h/a.jpg")).not.toHaveProperty("coverImageUrl");
    expect(map("cover_image: https://h/a.jpg")).not.toHaveProperty("coverImageUrl");
    expect(map("image: http://h/b.jpg")).not.toHaveProperty("coverImageUrl");
  });
});
