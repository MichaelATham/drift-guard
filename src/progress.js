const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const elapsed = (ms) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);

/** Used when progress is off (--quiet, tests, library use). */
export const SILENT = { step() {}, detail() {}, end() {} };

/**
 * Live status on stderr, so stdout stays clean for the report and for --json.
 * In a terminal: a spinner on the current step, then a "✔ step (time)" line when it finishes.
 * Elsewhere (CI logs, pipes): one plain line per step.
 *
 *   step(label)   start a step (finishing the previous one)
 *   detail(text)  update the running step, e.g. "12/40"
 *   end()         finish the last step
 */
export function createProgress(stream = process.stderr, { verbose = false } = {}) {
  const tty = Boolean(stream.isTTY);
  const color = !process.env.NO_COLOR && (Boolean(process.env.FORCE_COLOR) || tty);
  const dim = (s) => (color ? `\u001b[2m${s}\u001b[0m` : s);
  const green = (s) => (color ? `\u001b[32m${s}\u001b[0m` : s);
  let label = null;
  let extra = '';
  let started = 0;
  let frame = 0;
  let timer = null;

  const draw = () => {
    if (!tty || label === null) return;
    const text = `${FRAMES[frame++ % FRAMES.length]} ${label}${extra ? dim(` ${extra}`) : ''} ${dim(elapsed(Date.now() - started))}`;
    stream.write(`\r\u001b[2K${text.slice(0, (stream.columns || 100) + (color ? 20 : 0))}`);
  };
  const finish = () => {
    if (label === null) return;
    if (timer) clearInterval(timer);
    timer = null;
    const line = `${green('✔')} ${label.padEnd(52)} ${extra.padEnd(20)} ${dim(elapsed(Date.now() - started).padStart(6))}`;
    // In a terminal the spinner already showed each step; once done it gives way to the next (unless --verbose).
    if (tty && !verbose) stream.write('\r\u001b[2K');
    else stream.write(tty ? `\r\u001b[2K${dim(line)}\n` : `${line}\n`);
    label = null;
    extra = '';
  };

  return {
    step(next) {
      finish();
      label = next;
      started = Date.now();
      // Draw at once: the next thing we do may block (type-checking, npm install, your test suite).
      if (tty) {
        draw();
        timer = setInterval(draw, 80);
        timer.unref();
      } else stream.write(`… ${next}\n`);
    },
    detail(text) {
      // In a log there is no line to redraw, so only narrate the slow sub-steps ("3/10 · model is reading x").
      if (!tty && label !== null && text !== extra && text.includes(' · ')) stream.write(`  ${text}\n`);
      extra = text;
      draw();
    },
    end: finish,
  };
}
