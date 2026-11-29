const securityHeaders = {
  "Cache-Control": "no-cache",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

function asset(body: string, contentType: string, headers?: Record<string, string>) {
  return { body, headers: { ...securityHeaders, "Content-Type": `${contentType}; charset=utf-8`, ...headers } };
}

export type ConsoleAssets = ReadonlyMap<string, ReturnType<typeof asset>>;

export async function loadConsoleAssets(): Promise<ConsoleAssets> {
  const [html, css, build] = await Promise.all([
    Bun.file(new URL("./index.html", import.meta.url)).text(),
    Bun.file(new URL("./styles.css", import.meta.url)).text(),
    Bun.build({ entrypoints: [`${import.meta.dir}/client.ts`], target: "browser", minify: true }),
  ]);
  const [script] = build.outputs;
  if (!build.success || !script?.size) throw new Error("Failed to bundle the Web console.");
  return new Map([
    [
      "/",
      asset(html, "text/html", {
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      }),
    ],
    ["/assets/app.css", asset(css, "text/css")],
    ["/assets/app.js", asset(await script.text(), "text/javascript")],
  ]);
}
