import { renderToString } from "react-dom/server";
import { HelmetProvider } from "react-helmet-async";
import App, { siteUrl } from "./App";

export function render() {
  // Helmet 3 uses React 19's native head hoisting. Render a document so the
  // production HTML receives metadata in <head> before any JavaScript runs.
  const document = renderToString(
    <html lang="en">
      <head />
      <body>
        <div id="root">
          <HelmetProvider>
            <App />
          </HelmetProvider>
        </div>
      </body>
    </html>,
  );
  const head = document.match(/<head>([\s\S]*?)<\/head>/)?.[1];
  const html = document
    .split('<div id="root">')[1]
    ?.replace(/<\/div><\/body><\/html>$/, "");
  if (!head || !html)
    throw new Error(
      "Document prerender did not produce head and body content.",
    );
  return {
    html,
    head,
    siteUrl,
  };
}
