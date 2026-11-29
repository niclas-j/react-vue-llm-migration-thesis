"use strict";

// Liveness signal for the harness: a node process whose event loop is blocked cannot be ended by
// the runner's own per-test timeout, and the runner reports only at the end. Each main thread
// rewrites <VH_HEARTBEAT_DIR>/<pid> once per second; the harness reads the file's mtime.
// Worker threads stay silent: their liveness cannot be told apart from outside the process.
// ES5 only and no `node:` specifiers: the file also loads under historical Node majors.
(function heartbeat() {
  try {
    var dir = process.env.VH_HEARTBEAT_DIR;
    if (!dir) return;
    try {
      if (!require("worker_threads").isMainThread) return;
    } catch (error) {
      // Without the module there are no worker threads.
    }
    // Captured now: tests may install fake timers or mock fs later.
    var fs = require("fs");
    var writeFileSync = fs.writeFileSync;
    var unlinkSync = fs.unlinkSync;
    var startInterval = setInterval;
    var file = dir + "/" + process.pid;
    var beats = 0;
    var beat = function beat() {
      try {
        beats += 1;
        writeFileSync(file, String(beats));
      } catch (error) {
        // A removed directory ends the signal, never the process.
      }
    };
    beat();
    var timer = startInterval(beat, 1000);
    if (timer && typeof timer.unref === "function") timer.unref();
    // The extra listener must not bring the observed code one step closer to the
    // MaxListenersExceededWarning on stderr.
    if (typeof process.getMaxListeners === "function") {
      var maxListeners = process.getMaxListeners();
      if (maxListeners > 0) process.setMaxListeners(maxListeners + 1);
    }
    process.on("exit", function removeHeartbeat() {
      try {
        unlinkSync(file);
      } catch (error) {
        // Already gone.
      }
    });
  } catch (error) {
    // The preload must never change the outcome of the run it observes.
  }
})();
