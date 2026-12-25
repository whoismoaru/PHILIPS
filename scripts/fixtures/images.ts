/** What is written on the PnL images the bot sends. Import this before anything is drawn. */
import { createCanvas } from '@napi-rs/canvas';
import { sent } from './bot.js';

const written = new WeakMap<Buffer, string[]>();
{
  const sheet = createCanvas(1, 1);
  const [pen, page] = [sheet.getContext('2d'), sheet].map((x) => Object.getPrototypeOf(x));
  const { fillText } = pen;
  const { toBuffer } = page;
  let words: string[] = [];
  pen.fillText = function (text: string, ...at: number[]) {
    words.push(text);
    return fillText.call(this, text, ...at);
  };
  page.toBuffer = function (...as: unknown[]) {
    const image = toBuffer.apply(this, as);
    written.set(image, words);
    words = [];
    return image;
  };
}

/** The images about a position so far, each as the values under its labels. */
export const imagesOf = (id: string): Array<Record<string, string>> =>
  sent
    .filter((s) => s.method === 'sendDocument' && new RegExp(`^philips-${id}( \\+\\d+)?\\.png$`).test(s.payload.document.filename))
    .map((s) => {
      const words = written.get(s.payload.document.source)!;
      return Object.fromEntries(['deposit', 'received', 'fees'].map((label) => [label, words[words.findIndex((w) => w.toLowerCase() === label) + 1]]));
    });

/** Dollars as they are written there. */
export const usd = (n: number): string => `$${n.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
