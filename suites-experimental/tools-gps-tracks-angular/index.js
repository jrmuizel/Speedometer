/* global read, load, quit, __shellReportedErrors, __shellShutdown, __shellIterationWait, __shellSetFileRoot */
// Run the Tools-GPS-Tracks-Angular workload in a JavaScript shell.
//
// Loads polyfill.js (a browser shim), then the built app from dist/, and runs
// the steps of Tools-GPS-Tracks-Angular in suites-experimental/suites.mjs
// against it, the way the harness's async step runner does. Prints a
// "RESULTS-<step> <ms>" line per step and a "RESULTS-Total <ms>" line.
//
// Usage, from this directory or the repository root:
//   js index.js
//   d8 --allow-natives-syntax index.js
// or, for N iterations in fresh globals of one VM, from this directory:
//   js ../../shell-reload.js -- index.js N

function findWorkloadBase() {
    // SpiderMonkey and d8 resolve read() against the current directory.
    for (const base of ["", "suites-experimental/tools-gps-tracks-angular/"]) {
        try {
            read(`${base}polyfill.js`);
            return base;
        } catch {
            // Try the next candidate.
        }
    }
    throw new Error("Run index.js from suites-experimental/tools-gps-tracks-angular/ or the repository root.");
}

const workloadBase = findWorkloadBase();
load(`${workloadBase}polyfill.js`);

// The harness runs in its own window, so its timers, frames and promises
// are the shim's, not the page's (which the app's benchmark-override.mjs
// and zone.js replace). Keep them before the app loads.
const harness = {
    requestAnimationFrame: globalThis.requestAnimationFrame,
    setTimeout: globalThis.setTimeout,
    Promise: globalThis.Promise,
};

const appDirectory = `${workloadBase}dist/`;

// A loader for the app's ES modules, which esbuild emits with default
// imports of the import map's bare specifiers ('import X from"uplot"') and
// one export statement at the end. Each module runs once, in a strict
// function, so that its top-level declarations stay out of the global
// scope, as a module's do. The imports are removed in place and bound on the
// first line, so that line numbers match the file.
const importPattern = /\bimport\s*([A-Za-z_$][\w$]*)\s*from\s*"([^"]+)";?/g;
const exportPattern = /\bexport\s*\{([^}]*)\};?/g;

function moduleLoader(importMap) {
    const loaded = new Map();
    function load(specifier) {
        const path = appDirectory + (importMap[specifier] ?? specifier).replace(/^\.\//, "");
        if (loaded.has(path))
            return loaded.get(path);
        let source = read(path);
        const bindings = [];
        // Only the import map's specifiers: the pattern also matches import
        // statements in strings, such as the ones Angular's compiler emits.
        source = source.replace(importPattern, (match, name, from) => {
            if (!(from in importMap))
                return match;
            bindings.push([name, from]);
            return "";
        });
        let exportCount = 0;
        source = source.replace(exportPattern, (match, list) => {
            exportCount++;
            const entries = list.split(",").map((entry) => {
                const [local, exported = local] = entry.trim().split(/\s+as\s+/);
                return `${JSON.stringify(exported)}: ${local}`;
            });
            return `return { ${entries.join(", ")} };`;
        });
        if (exportCount > 1)
            throw new Error(`${path} has more than one export statement, which the shell's loader doesn't handle`);
        const imports = {};
        for (const [, from] of bindings) {
            if (!(from in imports))
                imports[from] = load(from);
        }
        const header = bindings.map(([name, from]) => `const ${name} = __imports[${JSON.stringify(from)}].default;`).join(" ");
        const evaluate = (0, eval)(`(function (__imports) { "use strict"; ${header} ${source}\n})\n//# sourceURL=${path}`);
        const exports = evaluate(imports) ?? {};
        loaded.set(path, exports);
        return exports;
    }
    return load;
}

// Builds the page from dist/index.html: the body's markup, then its module
// scripts in document order.
function loadApp() {
    __shellSetFileRoot(appDirectory);
    const html = read(`${appDirectory}index.html`);

    const importMapMatch = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html);
    const importMap = importMapMatch ? JSON.parse(importMapMatch[1]).imports : {};

    const bodyMatch = /<body([^>]*)>([\s\S]*)<\/body>/.exec(html);
    if (!bodyMatch)
        throw new Error("No body in dist/index.html");
    const scriptPattern = /<script\b[^>]*\bsrc="([^"]+)"[^>]*><\/script>/g;
    const attributeHolder = document.createElement("div");
    attributeHolder.innerHTML = `<body-attributes${bodyMatch[1]}></body-attributes>`;
    for (const name of attributeHolder.firstChild.getAttributeNames())
        document.body.setAttribute(name, attributeHolder.firstChild.getAttribute(name));
    // The shim doesn't run module scripts it parses; they're loaded below.
    document.body.innerHTML = bodyMatch[2];

    const moduleScripts = [];
    for (const match of html.matchAll(scriptPattern)) {
        if (!/type="module"/.test(match[0]))
            throw new Error(`dist/index.html has a classic script, ${match[1]}, which the shell doesn't load`);
        moduleScripts.push(match[1]);
    }
    const loadModule = moduleLoader(importMap);
    for (const src of moduleScripts)
        loadModule(src);

    document.dispatchEvent(new Event("DOMContentLoaded", { bubbles: true }));
    window.dispatchEvent(new Event("load"));
}

// The harness's Page and PageElement (resources/benchmark-runner.mjs), for
// what the Tools-GPS-Tracks-Angular steps use.
class PageElement {
    #node;
    constructor(node) {
        this.#node = node;
    }
    click() {
        this.#node.click();
    }
}

const page = {
    querySelector(selector) {
        const element = document.querySelector(selector);
        return element === null ? null : new PageElement(element);
    },
    addEventListener(name, listener, options) {
        window.addEventListener(name, listener, options);
    },
    // The shell has no layout to force.
    layout() {},
    waitForElement(selector) {
        return new harness.Promise((resolve) => {
            const resolveIfReady = () => {
                const element = this.querySelector(selector);
                harness.requestAnimationFrame(element ? () => resolve(element) : resolveIfReady);
            };
            resolveIfReady();
        });
    },
};

// The steps of Tools-GPS-Tracks-Angular in suites-experimental/suites.mjs:
// each clicks a button and waits for the event the app dispatches when it is
// done. Keep the two in sync.
function gpsTracksSteps() {
    const clickAndWait = (buttonSelector, eventName) => async (page) => {
        const complete = new harness.Promise((resolve) => {
            page.addEventListener(eventName, resolve, { once: true });
        });
        page.querySelector(buttonSelector).click();
        await complete;
        page.layout();
    };
    return [
        { name: "LoadAndParseFiles", run: clickAndWait("#btn-step-load", "load-and-parse-complete") },
        { name: "DisplayAnalysisMetrics", run: clickAndWait("#btn-step-analysis", "analysis-complete") },
        { name: "DisplayInsights", run: clickAndWait("#btn-step-insights", "insights-complete") },
        { name: "DisplayDetails", run: clickAndWait("#btn-step-details", "details-complete") },
        { name: "DisplayAggregateMetrics", run: clickAndWait("#btn-step-aggregate", "aggregate-complete") },
        { name: "DisplayEvolutionMetrics", run: clickAndWait("#btn-step-evolution", "evolution-complete") },
        { name: "DisplayCourses", run: clickAndWait("#btn-step-courses", "courses-complete") },
    ];
}

// The suite's prepare().
async function prepare() {
    await page.waitForElement("#app-is-ready");
}

// Like AsyncRAFStepScheduler (resources/shared/step-scheduler.mjs): the step
// runs in an animation frame callback, and the async phase ends at a timer
// queued in the same frame, after that frame's rendering update.
function runStep(step) {
    return new harness.Promise((resolve, reject) => {
        let syncStart, syncEnd;
        let gotSync = false;
        let gotTimer = false;
        const finish = () => {
            if (!gotSync || !gotTimer)
                return;
            const asyncEnd = performance.now();
            resolve({ sync: syncEnd - syncStart, async: asyncEnd - syncEnd });
        };
        harness.requestAnimationFrame(() => {
            syncStart = performance.now();
            step.run(page).then(() => {
                syncEnd = performance.now();
                gotSync = true;
                finish();
            }, reject);
        });
        harness.requestAnimationFrame(() => {
            harness.setTimeout(() => {
                gotTimer = true;
                finish();
            }, 0);
        });
    });
}

function checkForReportedErrors(when) {
    if (__shellReportedErrors.length)
        throw new Error(`The page reported ${__shellReportedErrors.length} error(s) ${when}; see above.`);
}

// The app catches errors in parsing a file and only lists the file as
// skipped, and the steps dispatch their completion event even when they
// throw, so check that the work happened.
function checkStepResult(name) {
    if (name === "LoadAndParseFiles") {
        const manifest = JSON.parse(read(`${appDirectory}test-data/manifest.json`));
        const tracks = document.querySelectorAll(".track-item").length;
        if (tracks !== manifest.length) {
            const skipped = window.__trackStateService?.skippedImports ?? [];
            const reasons = skipped.map(({ name, reason }) => `\n  ${name}: ${reason}`).join("");
            throw new Error(`LoadAndParseFiles listed ${tracks} tracks, not ${manifest.length}${reasons}`);
        }
    }
}

async function run() {
    loadApp();
    await prepare();
    checkForReportedErrors("while loading");
    let total = 0;
    for (const step of gpsTracksSteps()) {
        const { sync, async } = await runStep(step);
        checkForReportedErrors(`in ${step.name}`);
        checkStepResult(step.name);
        total += sync + async;
        console.log(`RESULTS-${step.name} ${sync + async}`);
    }
    console.log(`RESULTS-Total ${total}`);
}

// Under shell-reload.js, tell it when this iteration ends, since that's after
// the script finishes evaluating.
const iterationDone = typeof __shellIterationWait === "function" ? __shellIterationWait() : null;

run().then(
    () => {
        __shellShutdown();
        if (iterationDone)
            iterationDone();
    },
    (error) => {
        __shellShutdown();
        if (iterationDone) {
            iterationDone(error);
            return;
        }
        console.log(error && error.stack ? `${error}\n${error.stack}` : String(error));
        // Exit with an error status where the shell allows it.
        if (typeof quit === "function")
            quit(1);
        throw error;
    }
);
