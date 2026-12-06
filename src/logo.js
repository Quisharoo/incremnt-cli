import chalk from 'chalk';
import process from 'node:process';

const startColor = { r: 0, g: 255, b: 163 }; // #00ffa3
const endColor = { r: 59, g: 130, b: 246 };  // #3b82f6

function interpolateColor(start, end, factor) {
  const r = Math.round(start.r + (end.r - start.r) * factor);
  const g = Math.round(start.g + (end.g - start.g) * factor);
  const b = Math.round(start.b + (end.b - start.b) * factor);
  return { r, g, b };
}

// Extracted from figlet 'ANSI Regular' output for 'INCREMNT'
// We use '#' in source so the ASCII art stays ASCII-only and easy to edit,
// then render as '█' block characters at runtime.
const rawLines = [
  '## ###    ##  ###### ######  ####### ###    ### ###    ## ######## ',
  '## ####   ## ##      ##   ## ##      ####  #### ####   ##    ##    ',
  '## ## ##  ## ##      ######  #####   ## #### ## ## ##  ##    ##    ',
  '## ##  ## ## ##      ##   ## ##      ##  ##  ## ##  ## ##    ##    ',
  '## ##   ####  ###### ##   ## ####### ##      ## ##   ####    ##    '
];

// 3D Drop Shadow offset exactly like Gemini CLI
const SHADOW_OFFSET_X = 1;
const SHADOW_OFFSET_Y = 1;

const totalLines = 5 + SHADOW_OFFSET_Y;
const lineLength = rawLines[0].length + SHADOW_OFFSET_X;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function buildLogoLine(row, gradientStartIdx) {
  let lineStr = '';

  for (let c = 0; c < lineLength; c++) {
    const fgY = row;
    const fgX = c;
    const hasFg = (fgY >= 0 && fgY < 5 && fgX >= 0 && fgX < rawLines[0].length && rawLines[fgY][fgX] === '#');

    const bgY = row - SHADOW_OFFSET_Y;
    const bgX = c - SHADOW_OFFSET_X;
    const hasBg = (bgY >= 0 && bgY < 5 && bgX >= 0 && bgX < rawLines[0].length && rawLines[bgY][bgX] === '#');

    if (hasFg) {
      if (fgX < gradientStartIdx) {
        lineStr += chalk.white('█');
      } else {
        const factor = Math.max(0, Math.min(1, (fgX - gradientStartIdx) / (rawLines[0].length - gradientStartIdx - 2)));
        const col = interpolateColor(startColor, endColor, factor);
        lineStr += chalk.rgb(col.r, col.g, col.b)('█');
      }
    } else if (hasBg) {
      const shadowFactor = 0.35;
      if (bgX < gradientStartIdx) {
        lineStr += chalk.rgb(Math.round(255 * shadowFactor), Math.round(255 * shadowFactor), Math.round(255 * shadowFactor))('█');
      } else {
        const factor = Math.max(0, Math.min(1, (bgX - gradientStartIdx) / (rawLines[0].length - gradientStartIdx - 2)));
        const col = interpolateColor(startColor, endColor, factor);
        lineStr += chalk.rgb(Math.round(col.r * shadowFactor), Math.round(col.g * shadowFactor), Math.round(col.b * shadowFactor))('█');
      }
    } else {
      lineStr += ' ';
    }
  }

  return lineStr;
}

export function getLogoLines() {
  // Gradient starts at the 'M' character position
  // I: 0, N: 3, C: 14, R: 21, E: 29, M: 37
  const gradientStartIdx = 37;
  const lines = [];

  for (let r = 0; r < totalLines; r++) {
    lines.push(buildLogoLine(r, gradientStartIdx));
  }

  return lines;
}

export async function printLogo(stdout = process.stdout) {
  const lines = getLogoLines();
  stdout.write('\n');
  for (const line of lines) {
    stdout.write(`${line}\n`);
    await sleep(80);
  }
  stdout.write('\n');
}
