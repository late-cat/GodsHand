import { expect, it } from "vitest";
import { isOurs } from "../src/retire.js";

it("recognises only this program, started by node", () => {
  for (const line of ["node /Users/a/.npm/_npx/b25/node_modules/.bin/godshand", "/usr/local/bin/node /Users/a/GodsHand/dist/main.js", "node /x/node_modules/godshand/dist/main.js"]) expect(isOurs(line), line).toBe(true);
  for (const line of ["node /Users/a/shop/dist/main.js", "/usr/bin/python3 /a/.bin/godshand", "node server.js --name /.bin/godshand-other", "vim /a/GodsHand/dist/main.js", ""]) expect(isOurs(line), line).toBe(false);
});
