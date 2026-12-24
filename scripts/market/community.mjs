import { join, resolve } from "node:path";
import { parseArgs, stripVTControlCharacters } from "node:util";
import {
  cleanTemp,
  prepareSubmission,
  projection,
  readSubmission,
  unpack,
} from "./community-bundle.mjs";
import { approveSubmission } from "./community-market.mjs";

export { approveSubmission, buildReviewedMarket } from "./community-market.mjs";
export { prepareSubmission };

async function main([command, ...args]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      extract: { type: "string" },
      digest: { type: "string" },
      author: { type: "string" },
      "github-id": { type: "string" },
      issue: { type: "string" },
    },
  });
  let result;
  if (command === "prepare" && positionals.length === 2 && !Object.keys(values).length) {
    const bundle = await prepareSubmission(...positionals);
    result = { ...projection(bundle), packageDigest: bundle.packageDigest };
  } else if (
    command === "inspect" &&
    positionals.length === 1 &&
    Object.keys(values).every((k) => k === "extract")
  ) {
    const bundle = await readSubmission(positionals[0]);
    if (values.extract) await unpack(bundle, resolve(values.extract));
    else await cleanTemp((work) => unpack(bundle, join(work, "reviewed")));
    result = { ...projection(bundle), packageDigest: bundle.packageDigest };
  } else if (
    command === "approve" &&
    positionals.length === 2 &&
    Object.keys(values).length === 4 &&
    !values.extract
  ) {
    result = await approveSubmission(...positionals, {
      digest: values.digest,
      author: values.author,
      githubId: values["github-id"],
      issue: values.issue,
    });
  } else {
    throw new Error(
      "prepare <source-dir> <new-submission.json> | inspect <submission.json> [--extract <new-dir>] | approve <submission.json> <market-dir> --digest <sha256> --author <verified-login> --github-id <numeric-account-id> --issue <number>",
    );
  }
  console.log(JSON.stringify(result, null, 2));
}
if (import.meta.main)
  main(process.argv.slice(2)).catch((error) => {
    console.error(stripVTControlCharacters(error.message));
    process.exitCode = 1;
  });
