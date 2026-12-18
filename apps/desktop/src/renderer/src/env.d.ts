import type { Bridge } from "../../shared.js";

declare global {
  interface Window {
    kaelvik: Bridge;
  }
}
