/**
 * `arc introspect <entry>` is `arc describe <entry> --text`: one projection, two renderings.
 */

import { describe } from "./describe.js";

export async function introspect(args: string[]): Promise<void> {
  const entryPath = args.find((a) => !a.startsWith("--"));
  if (!entryPath) {
    throw new Error(
      "Missing entry-file argument\n" +
        "Usage: arc introspect <entry-file>\n" +
        "Where entry-file exports your defineResource() results.\n" +
        "Example: arc introspect ./src/resources.js",
    );
  }
  await describe([...args.filter((a) => a !== "--json" && a !== "--pretty"), "--text"]);
}
