"use strict";

// Testrunner planen ihre Worker nach der Kernzahl; im Container zählt das PID-Limit die Threads
// aller parallelen Läufe zusammen. Der Deckel muss deshalb vor dem Runner in os selbst stehen,
// weil die Worker-Flags je Vitest-/Jest-Major anders heißen oder gar nicht existieren.
var os = require("os");

var parsed = parseInt(process.env.VH_CPU_LIMIT, 10);
var limit = Math.max(1, parsed || 2);

var realCpus = os.cpus;
os.cpus = function cpus() {
  var list = realCpus.call(os);
  if (!Array.isArray(list) || list.length === 0) return list;
  return list.slice(0, limit);
};

os.availableParallelism = function availableParallelism() {
  return limit;
};

// ESM-Named-Imports (`import { cpus } from "node:os"`) binden sonst weiter das Original.
// Vor Node 12.12 existiert die Funktion nicht; dort gibt es auch keine ESM-Bindungen.
var moduleApi = require("module");
if (typeof moduleApi.syncBuiltinESMExports === "function")
  moduleApi.syncBuiltinESMExports();
