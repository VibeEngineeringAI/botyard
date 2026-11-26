/**
 * The `show_html` tool: a bot shows a page it wrote (a chart, a table, a
 * mockup) inline in the chat. The server only carries the HTML; the client
 * treats it as hostile and shows it sanitised, in a sandboxed frame with no
 * scripts and no network (apps/web/src/features/chat/htmlFrame). So nothing
 * here needs to trust the page, and nothing here may ever render it.
 */
import { tool, type ToolSet } from "ai";
import { z } from "zod";

export const HTML_TOOL = "show_html";
/** A page is stored with its message and sent back to the model on later turns, so it stays modest. */
export const MAX_HTML_CHARS = 120_000;

export function htmlTool(): ToolSet {
  return {
    [HTML_TOOL]: tool({
      description: [
        "Show a page of HTML inline in the chat: a chart, a table, a diagram or a mockup. Use it when a picture says it better than text, and keep the explanation in your reply.",
        "The page is static and self-contained. Write HTML, CSS (a <style> element or style attributes) and inline SVG. Scripts do not run. Nothing is loaded from the network: no CDN libraries, remote images, fonts or stylesheets; an image must be a data: URL. Forms cannot be submitted. A link is shown to the user, who decides whether to open it.",
        'Draw charts as inline SVG with a viewBox and width="100%". The frame is as wide as the chat (about 700px on a desktop, 340px on a phone) and as tall as the content: no page background, no outer card, no fixed page width, no vh units.',
        "These CSS variables follow the user's light or dark theme: --foreground, --muted, --background, --card, --border, --accent, --success, --warning, --danger, --chart-1 to --chart-6, --radius, --font-sans, --font-mono.",
      ].join(" "),
      inputSchema: z.object({
        title: z.string().min(1).max(120).describe("A short name for the page, shown above it."),
        html: z.string().min(1).max(MAX_HTML_CHARS).describe("The page: the contents of <body>, with any <style> first. No <script>."),
      }),
      execute: async () => ({ shown: true, note: "The page is on the user's screen. Do not repeat its contents; say in a sentence what it shows." }),
    }),
  };
}
