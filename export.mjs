import { createTimeline, transitionText } from "./timeline.mjs";
import { categoryKey } from "./cards.mjs";

const width = 720;
const preferredPixelRatio = 2;
const maxCanvasDimension = 30000;
const maxPageHeight = Math.floor(maxCanvasDimension / preferredPixelRatio);
const splitOverlap = 48;
const pagePadding = 28;
const listMargin = 10;

const line = value => String(value || "").replace(/\s+/gu, " ").trim();
const markdownText = value => line(value).replace(/[\\`*_{}\[\]<>#]/g, "\\$&");

export function toMarkdown(title, result) {
  const sections = [`# ${markdownText(title)}`];
  const names = new Map();
  for (const [index, card] of result.cards.entries()) {
    const key = categoryKey(card.category);
    if (!names.has(key)) names.set(key, card.category);
    sections.push(`## ${String(index + 1).padStart(2, "0")} / ${markdownText(names.get(key))}`,
      `### ${markdownText(card.title)}`);
    if (card.retained.length) sections.push("#### 保留", card.retained.map(text => `- ${markdownText(text)}`).join("\n"));
    if (card.discarded.length) sections.push("#### 舍弃", card.discarded.map(({ idea, reason }) =>
      `- ${markdownText(idea)}（${markdownText(reason)}）`).join("\n"));
    if (line(card.detail)) sections.push("#### 思考依据", markdownText(card.detail));
    const transition = transitionText(card.transitionToNext);
    if (transition && index + 1 < result.cards.length) sections.push(`↓ **思路转化**：${markdownText(transition)}`);
  }
  return `${sections.join("\n\n")}\n`;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function sheet() {
  const content = element("article", "export-sheet");
  content.style.width = `${width}px`;
  content.style.padding = `${pagePadding}px`;
  return content;
}

async function stylesheet() {
  const [css, arrow] = await Promise.all(["panel.css", "icons/transition.svg"].map(path =>
    fetch(chrome.runtime.getURL(path)).then(response => {
      if (!response.ok) throw new Error("Export assets unavailable");
      return response.text();
    })));
  return { css, arrow: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(arrow)}` };
}

function buildSheet(title, result, arrow) {
  const content = sheet();
  const header = element("header", "export-heading");
  header.append(element("h1", undefined, title));
  const list = element("ol", "timeline");
  list.style.marginTop = `${listMargin}px`;
  createTimeline(element("nav"), list, undefined, { exportMode: true }).render(result);
  for (const image of list.querySelectorAll(".transition img")) image.src = arrow;
  content.append(header, list);
  return { content, list };
}

function imageMarkup(content, css) {
  const wrapper = element("div");
  wrapper.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
  wrapper.append(element("style", undefined, css), content.cloneNode(true));
  return new XMLSerializer().serializeToString(wrapper);
}

async function rasterize(markup, height, offset = 0) {
  const pixelWidth = width * preferredPixelRatio;
  const pixelHeight = height * preferredPixelRatio;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pixelWidth}" height="${pixelHeight}" viewBox="0 0 ${width} ${height}">
    <foreignObject width="${width}" height="${height}">
      <div xmlns="http://www.w3.org/1999/xhtml" style="position:relative;width:${width}px;height:${height}px;overflow:hidden">
        <div style="position:absolute;top:-${offset}px;left:0;width:${width}px">${markup}</div>
      </div>
    </foreignObject>
  </svg>`;
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const canvas = element("canvas");
  canvas.width = pixelWidth;
  canvas.height = pixelHeight;
  const context = canvas.getContext("2d", { alpha: false });
  context.fillStyle = "#fdfdfd";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve, reject) => canvas.toBlob(value =>
    value ? resolve(value) : reject(new Error("Image encoding failed")), "image/jpeg", 0.94));
  return blob;
}

function* imagePages(height, cardOffsets) {
  let offset = 0;
  while (height - offset > maxPageHeight) {
    const limit = offset + maxPageHeight;
    const nextCard = cardOffsets.findLast(top => top <= limit && top > offset + maxPageHeight / 2);
    yield { offset, height: (nextCard ?? limit) - offset };
    // A single oversized card may span images. Preserve the lines at the seam.
    offset = nextCard ?? limit - splitOverlap;
  }
  yield { offset, height: height - offset };
}

export async function exportResult(format, conversationTitle, result) {
  const title = line(conversationTitle) || "ChatGPT 对话";
  const basename = `${title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/, "").slice(0, 80) || "ChatGPT"}-Think Line`;
  if (format === "md") return { filename: `${basename}.md`, blob: new Blob([toMarkdown(title, result)], { type: "text/markdown;charset=utf-8" }) };
  if (format !== "jpg") throw new Error("Unsupported export format");
  const { css, arrow } = await stylesheet();
  const scratch = element("div", "export-scratch");
  scratch.setAttribute("aria-hidden", "true");
  const { content, list } = buildSheet(title, result, arrow);
  scratch.append(content);
  document.body.append(scratch);
  try {
    await document.fonts.ready;
    const bounds = content.getBoundingClientRect();
    const height = Math.ceil(bounds.height);
    const markup = imageMarkup(content, css);
    if (height <= maxPageHeight) return { filename: `${basename}.jpg`, blob: await rasterize(markup, height) };
    const offsets = [...list.children].map(item => Math.floor(item.getBoundingClientRect().top - bounds.top));
    const slices = [...imagePages(height, offsets)];
    const digits = Math.max(2, String(slices.length).length);
    const pages = [];
    for (const page of slices) {
      const number = String(pages.length + 1).padStart(digits, "0");
      pages.push({ filename: `${basename}-${number}.jpg`, blob: await rasterize(markup, page.height, page.offset) });
    }
    const { archiveImages } = await import("./image-archive.mjs");
    return { filename: `${basename}-JPG.zip`, blob: await archiveImages(pages) };
  } finally {
    scratch.remove();
  }
}

export function saveExport({ filename, blob }) {
  const href = URL.createObjectURL(blob);
  const link = element("a");
  link.href = href;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 60000);
}
