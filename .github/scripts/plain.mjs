/**
 * Text from the scanned code, for a public comment: control characters gone, and no
 * mention, HTML, image or link in it works. Same as src/report/printable.ts.
 */
export const plain = (s) =>
  String(s)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/@(?=[\w-])/g, "@\u200b")
    .replace(/<(?=[a-z/!])/gi, "<\u200b")
    .replace(/\](?=[([])/g, "]\u200b")
    .replace(/:\/\//g, ":\u200b//")
    .trim();
