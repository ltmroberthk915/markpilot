// The displayed text is always shaped by the editor itself. This context only
// resolves native typefaces for upcoming symbols on a separate renderer thread.
let context;
self.onmessage = ({ data: { font, lang, direction, symbols } }) => {
  context ||= new OffscreenCanvas(1, 1).getContext('2d');
  if (!context) return;
  context.font = font;
  if ('lang' in context) context.lang = lang;
  context.direction = direction;
  for (const char of symbols) context.measureText(char);
};
