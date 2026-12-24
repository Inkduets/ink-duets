import { createContext } from "preact";
import { useContext } from "preact/hooks";
import proCss from "./pro.css?inline";
import simpleCss from "./simple.css?inline";

/** Two faces of one app. They share the wallet, the prices, the contracts and every option bought. */
export type Look = "simple" | "pro";

const KEY = "ink-view";
const CSS: Record<Look, [string, string]> = { simple: [simpleCss, "#9d86ff"], pro: [proCss, "#0b0a10"] };

/** The one chosen last on this device. Simple for anyone new. */
export const savedLook = (): Look => (localStorage.getItem(KEY) === "pro" ? "pro" : "simple");
export const saveLook = (look: Look) => localStorage.setItem(KEY, look);

const sheet = document.head.appendChild(document.createElement("style"));
/** Swaps the whole stylesheet, because the two use the same class names for different things. */
export function dress(look: Look) {
  if (sheet.dataset.look === look) return;
  const [css, color] = CSS[look];
  sheet.dataset.look = look;
  sheet.textContent = css;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
}

export const LookContext = createContext<{ look: Look; setLook: (look: Look) => void }>({ look: "simple", setLook: () => {} });
export const useLook = () => useContext(LookContext);
