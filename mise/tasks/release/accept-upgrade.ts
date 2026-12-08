#!/usr/bin/env -S node --experimental-strip-types
//[MISE] description="Install two trusted native archives and verify the managed handoff"
//[MISE] depends=["setup"]

import assert from "node:assert/strict";
import { nativePlatform } from "../../../scripts/native-archive.ts";
import { acceptUpgrade } from "../../../scripts/upgrade-fixture.ts";

const [from, to, schemaArg, toSchemaArg, ...extra] = process.argv.slice(2);
const relative = toSchemaArg === undefined && (schemaArg === "same-schema" || schemaArg === "next-schema");
const [exactFrom, exactTo] = [Number(schemaArg), Number(toSchemaArg)];
assert(from && to && !extra.length && (relative ||
  (Number.isSafeInteger(exactFrom) && exactFrom >= 2 && Number.isSafeInteger(exactTo) && exactTo >= exactFrom)),
  "Usage: mise run release:accept-upgrade <from.tar.gz> <to.tar.gz> (same-schema | next-schema | <from-schema> <to-schema>)");
const platform = nativePlatform();
const run = await acceptUpgrade(from, to, relative ? schemaArg : { from: exactFrom, to: exactTo });
console.log(`${platform}: ${run.fromVersion} → ${run.toVersion}, schema ${run.fromSchema} → ${run.toSchema}: verified handoff + watch list ${run.elapsedMs.toFixed(1)} ms`);
