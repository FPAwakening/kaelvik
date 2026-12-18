import { describe, expect, it } from "vitest";
import { patchFiles } from "./patch.js";

const PATCH = `diff --git a/a.txt b/a.txt
index 5626abf..f719efd 100644
--- a/a.txt
+++ b/a.txt
@@ -1 +1 @@
-one
+two
diff --git a/new dir/b.txt b/new dir/b.txt
new file mode 100644
index 0000000..e69de29
diff --git a/logo.png b/logo.png
index 1111111..2222222 100644
GIT binary patch
literal 3
KcmZ?wbYK7h00000
`;

describe("patchFiles", () => {
  it("splits a git patch into files and keeps only their hunks", () => {
    const files = patchFiles(PATCH);
    expect(files.map((file) => file.path)).toEqual(["a.txt", "new dir/b.txt", "logo.png"]);
    expect(files[0]?.hunks).toBe("@@ -1 +1 @@\n-one\n+two");
    expect(files[1]?.hunks).toBe("");
    expect(files[2]?.binary).toBe(true);
    expect(patchFiles("")).toEqual([]);
  });
});
