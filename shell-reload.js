/* global scriptArgs, arguments, read, newGlobal, Realm, $262, quit */
// Run a suite's index.js N times, each in a fresh global (like an iframe
// reload), within a single VM so JIT state and IC feedback carry over between
// iterations, more closely matching what happens in the browser.
//
// Usage (from the suite directory, e.g. resources/todomvc/architecture-examples/react):
//   <shell> [shell-args] /path/to/shell-reload.js -- [file=index.js] [N=10]
//
// Works with SpiderMonkey (newGlobal), V8/d8 (Realm) and JSC ($262.createRealm).
// Each iteration is preceded by an "ITERATION-START <i>" line.
//
// An iteration ends when its script finishes evaluating, unless the script is
// asynchronous: then, while it evaluates, it calls __shellIterationWait(),
// which returns a done(error) callback, and the iteration ends when it calls
// that. The next iteration starts after that, from a new task, so that each
// runs alone on the event loop. A script whose done() gets an error stops
// the run with a non-zero exit status.

var args = typeof scriptArgs !== "undefined" ? scriptArgs : arguments;
args = Array.prototype.filter.call(args, (a) => a !== "--");
var file = args[0] || "index.js";
var N = args[1] ? +args[1] : 10;
if (!(N > 0))
    throw new Error(`Iteration count must be a positive integer, got: ${ args[1]}`);

var src = read(file);

// Evaluates src in a fresh global. hook becomes the global's
// __shellIterationWait. Returns a function that disposes of the global.
function evaluateInFreshGlobal(hook) {
    if (typeof newGlobal === "function") {
        // SpiderMonkey
        var global = newGlobal();
        global.__shellIterationWait = hook;
        global.evaluate(src, { fileName: file });
        return function () {};
    }
    if (typeof Realm !== "undefined") {
        // V8. Realm.shared is visible from every realm.
        var r = Realm.create();
        Realm.shared = hook;
        Realm.eval(r, "globalThis.__shellIterationWait = Realm.shared;");
        Realm.shared = undefined;
        Realm.eval(r, src);
        return function () {
            Realm.dispose(r);
        };
    }
    if (typeof $262 !== "undefined" && typeof $262.createRealm === "function") {
        // JSC
        var realm = $262.createRealm();
        realm.global.__shellIterationWait = hook;
        realm.evalScript(src);
        return function () {};
    }
    throw new Error("No supported API for creating a fresh global in this shell");
}

function runIteration(i, next) {
    print(`ITERATION-START ${ i}`);
    var waiting = false;
    var finished = false;
    var dispose;
    var finish = function (error) {
        if (finished)
            return;
        finished = true;
        if (error) {
            print(`Iteration ${ i } failed: ${ error && error.stack ? `${error }\n${ error.stack}` : error}`);
            if (typeof quit === "function")
                quit(1);
            throw error;
        }
        // Dispose of the global and start the next iteration from a fresh
        // task, outside the finished iteration's stack. A shell without timers
        // can only run synchronous scripts, so there it can happen right away.
        var proceed = function () {
            if (dispose)
                dispose();
            next();
        };
        if (typeof setTimeout === "function")
            setTimeout(proceed, 0);
        else
            proceed();
    };
    dispose = evaluateInFreshGlobal(function () {
        waiting = true;
        return finish;
    });
    if (!waiting)
        finish();
}

var iteration = 0;
function runNext() {
    if (iteration < N)
        runIteration(iteration++, runNext);
}
runNext();
