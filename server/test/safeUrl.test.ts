import assert from "node:assert/strict";
import { test } from "node:test";
// The reader's Markdown link filter is a pure function in the web package; it is tested here because
// this is the repo's test runner (node --test via tsx).
import { decodeEntities, safeUrl } from "../../web/src/lib/safeUrl.ts";

test("keeps ordinary links", () => {
  for (const u of ["https://example.com/a?b=1", "http://example.com", "mailto:a@b.co", "#chapter-2", "chapter2.xhtml#x", "/rel/path", "../up", "page.html", "//cdn.example.com/x"]) {
    assert.equal(safeUrl(u), u, u);
  }
});

test("drops script-capable schemes, however they are spelled", () => {
  for (const u of [
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "  javascript:alert(1)",
    "jav&#97;script:alert(1)",
    "jav&#x61;script:alert(1)",
    "javascript&colon;alert(1)",
    "java&Tab;script:alert(1)",
    "java\tscript:alert(1)",
    "java\nscript:alert(1)",
    "\u0001javascript:alert(1)",
    "&amp;#106;avascript:alert(1)",
    "vbscript:msgbox(1)",
    "data:text/html;base64,PHNjcmlwdD4=",
    "file:///etc/passwd",
    "blob:https://x/y",
    "",
  ]) {
    assert.equal(safeUrl(u), "#", JSON.stringify(u));
  }
});

test("images allow only http(s) and relative", () => {
  assert.equal(safeUrl("https://x.test/a.png", ["http", "https"]), "https://x.test/a.png");
  assert.equal(safeUrl("pic.png", ["http", "https"]), "pic.png");
  assert.equal(safeUrl("mailto:a@b.co", ["http", "https"]), "#");
  assert.equal(safeUrl("data:image/png;base64,AAAA", ["http", "https"]), "#");
});

test("decodes numeric and named entities, including double encoding", () => {
  assert.equal(decodeEntities("jav&#97;script&colon;"), "javascript:");
  assert.equal(decodeEntities("&amp;#97;"), "a");
  assert.equal(decodeEntities("a &unknown; b"), "a &unknown; b");
});
