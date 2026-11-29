import { expect, test } from "bun:test";
import { safeExternalUrl, setText } from "../web/dom.ts";

test("allows only absolute HTTP and HTTPS external links", () => {
  expect(safeExternalUrl("http://forge.example/owner/repo")).toBe("http://forge.example/owner/repo");
  expect(safeExternalUrl("HTTPS://FORGE.EXAMPLE/owner/repo/pull/17")).toBe("https://forge.example/owner/repo/pull/17");
  for (const url of [
    "javascript:alert(1)",
    "\tJaVa\nScRiPt:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///path",
    "blob:https://forge.example/id",
    "//forge.example/owner/repo",
    "/owner/repo",
    "",
  ]) {
    expect(safeExternalUrl(url)).toBeUndefined();
  }
});

test("writes untrusted display strings to textContent verbatim", () => {
  const payload = '<img src=x onerror="alert(1)"> & <script>alert(1)</script> 中文';
  const node = { textContent: "", innerHTML: "unchanged" };
  expect(setText(node, payload)).toBe(node);
  expect(node).toEqual({ textContent: payload, innerHTML: "unchanged" });
});
