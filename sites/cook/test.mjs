import assert from "node:assert/strict";
import {advanceLabel, answerQuestion, formatDraft, nextStage, stages} from "./cook.mjs";

assert.deepEqual(stages, ["New", "Preparing", "Ready", "Completed"]);
assert.equal(nextStage("New"), "Preparing");
assert.equal(nextStage("Ready"), "Completed");
assert.equal(nextStage("Completed"), null);
assert.equal(advanceLabel.New, "Start prep");
assert.equal(formatDraft([]), "No items selected.");
assert.equal(formatDraft(["Classic burger", "Fries", "Fries"]), "Classic burger · Fries × 2");
assert.equal(answerQuestion("How do I finish a kitchen ticket?"), "Tap Start prep, then Mark ready, then Complete after handoff.");
assert.equal(answerQuestion("How do I send a ticket?"), "Add a sample item in Build a ticket and tap Send to kitchen. The ticket appears as New.");
assert.equal(answerQuestion("How do I reset sample tickets?"), "Tap Reset sample tickets to clear this tab’s demo queue.");
assert.equal(answerQuestion("What is the weather?"), null);
console.log("cook tests passed");
