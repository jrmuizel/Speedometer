/* global read, load, quit, __shellReportedErrors, __shellShutdown, __shellIterationWait */
// Run the ChatStream-Octane workload in a JavaScript shell.
//
// Loads polyfill.js (a browser shim), then the built app from dist/octane/,
// and runs the steps of ChatStream-Octane in suites-experimental/suites.mjs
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
    for (const base of ["", "suites-experimental/chat-stream/"]) {
        try {
            read(`${base}polyfill.js`);
            return base;
        } catch {
            // Try the next candidate.
        }
    }
    throw new Error("Run index.js from suites-experimental/chat-stream/ or the repository root.");
}

const workloadBase = findWorkloadBase();
load(`${workloadBase}polyfill.js`);

function loadApp() {
    const appDirectory = `${workloadBase}dist/octane/`;
    const html = read(`${appDirectory}index.html`);
    const scriptMatch = /<script\b[^>]*\bsrc="\.\/([^"]+)"[^>]*><\/script>/.exec(html);
    if (!scriptMatch)
        throw new Error("No module script in dist/octane/index.html");
    const root = document.createElement("div");
    root.id = "root";
    document.body.appendChild(root);

    // The app is a module without imports. Run it in a strict function, so
    // that its top-level declarations stay out of the global scope, as a
    // module's do. Keep it on the first line so line numbers match the file.
    const path = appDirectory + scriptMatch[1];
    const source = read(path);
    (0, eval)(`(function () { "use strict"; ${source}\n})();\n//# sourceURL=${path}`);
}

// The harness's Page and PageElement (resources/benchmark-runner.mjs), for
// what the ChatStream steps use.
class PageElement {
    #node;
    constructor(node) {
        this.#node = node;
    }
    setValue(value) {
        this.#node.value = value;
    }
    click() {
        this.#node.click();
    }
    focus() {
        this.#node.focus();
    }
    dispatchEvent(eventName, options = { bubbles: true, cancellable: true }, eventType = Event) {
        this.#node.dispatchEvent(new eventType(eventName, options));
    }
    dispatchKeyEvent(type, keyCode, key, options) {
        let eventOptions = { bubbles: true, cancelable: true, keyCode, which: keyCode, key };
        if (options !== undefined)
            eventOptions = Object.assign(eventOptions, options);
        this.#node.dispatchEvent(new KeyboardEvent(type, eventOptions));
    }
}

const page = {
    querySelector(selector) {
        const element = document.querySelector(selector);
        return element === null ? null : new PageElement(element);
    },
    querySelectorAll(selector) {
        return document.querySelectorAll(selector).map((element) => new PageElement(element));
    },
    call(functionName) {
        window[functionName]();
        return null;
    },
    // The shell has no layout to force.
    layout() {},
    waitForElement(selector) {
        return new Promise((resolve) => {
            const resolveIfReady = () => {
                const element = this.querySelector(selector);
                requestAnimationFrame(element ? () => resolve(element) : resolveIfReady);
            };
            resolveIfReady();
        });
    },
};

// The steps of chatStreamTests() in suites-experimental/suites.mjs. Keep the
// two in sync.
function chatStreamSteps() {
    const flush = async (page) => {
        page.call("__benchFlush");
        await null;
    };
    const typeInto = (element, text) => {
        element.setValue(text);
        element.dispatchEvent("input");
    };
    const typeKey = (element, value, character) => {
        const code = character.charCodeAt(0);
        element.dispatchKeyEvent("keydown", code, character);
        element.dispatchKeyEvent("keypress", code, character);
        element.dispatchEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: character }, InputEvent);
        element.setValue(value);
        element.dispatchEvent("input", { bubbles: true, inputType: "insertText", data: character }, InputEvent);
        element.dispatchKeyEvent("keyup", code, character);
    };
    const sendPrompt = async (page, text) => {
        typeInto(page.querySelector(".prompt"), text);
        await flush(page);
        page.querySelector(".send").click();
        await flush(page);
    };
    // The browser step checks page.querySelector(".streaming") after every
    // chunk. The shim's querySelector walks the whole transcript in script,
    // which would make up a fifth of the streaming steps' time, where a
    // browser's native query costs little. So this keeps the reply that is
    // streaming and checks its class, finding it again only if it's replaced,
    // and checks at the end that no reply is still streaming.
    const drain = async (page) => {
        let guard = 0;
        let streaming = null;
        for (;;) {
            page.call("deliverChunk");
            if (streaming === null || !streaming.isConnected)
                streaming = document.querySelector(".streaming");
            if (streaming === null || !streaming.classList.contains("streaming"))
                break;
            await flush(page);
            if (++guard > 10000)
                throw new Error("drain never settled");
        }
        if (page.querySelector(".streaming"))
            throw new Error("A reply is still streaming after its last chunk");
        page.call("finishWordAnimations");
        page.call("flushComposer");
        await flush(page);
    };
    const prompts = ["How do I stream a response and render it as it arrives?", "Can you show the same thing with cancellation?"];
    return [
        {
            name: "StreamReplies",
            async run(page) {
                for (const text of prompts) {
                    await sendPrompt(page, text);
                    await drain(page);
                }
            },
        },
        {
            name: "SwitchConversations",
            async run(page) {
                const items = page.querySelectorAll(".conversation-item");
                for (let i = 1; i <= items.length; i++) {
                    items[i % items.length].click();
                    await flush(page);
                }
            },
        },
        {
            name: "StreamIntoLongConversation",
            async run(page) {
                page.querySelector('.conversation-item[data-conversation="3"]').click();
                await flush(page);
                await sendPrompt(page, "Summarize this conversation.");
                await drain(page);
            },
        },
        {
            name: "ExpandCards",
            async run(page) {
                const buttons = page.querySelectorAll('.ui-button[aria-expanded="false"]');
                for (const button of buttons) {
                    button.click();
                    await flush(page);
                }
            },
        },
        {
            name: "TypePrompt",
            async run(page) {
                const prompt = page.querySelector(".prompt");
                prompt.focus();
                await flush(page);
                const text = "Write a function that splits streamed text into Markdown blocks and memoizes each block by its source, then explain how it behaves when a code fence is still open.";
                for (let i = 1; i <= text.length; i++) {
                    typeKey(prompt, text.slice(0, i), text[i - 1]);
                    await flush(page);
                    page.layout();
                }
                page.call("flushComposer");
                await flush(page);
            },
        },
    ];
}

// The suite's prepare().
async function prepare() {
    await page.waitForElement(".conversation-item");
    page.call("resetComposer");
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

// Like AsyncRAFStepScheduler (resources/shared/step-scheduler.mjs): the step
// runs in an animation frame callback, and the async phase ends at a timer
// queued in the same frame, after that frame's rendering update.
function runStep(step) {
    return new Promise((resolve, reject) => {
        let syncStart, syncEnd;
        let gotSync = false;
        let gotTimer = false;
        const finish = () => {
            if (!gotSync || !gotTimer)
                return;
            const asyncEnd = performance.now();
            resolve({ sync: syncEnd - syncStart, async: asyncEnd - syncEnd });
        };
        requestAnimationFrame(() => {
            syncStart = performance.now();
            step.run(page).then(() => {
                syncEnd = performance.now();
                gotSync = true;
                finish();
            }, reject);
        });
        requestAnimationFrame(() => {
            setTimeout(() => {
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

async function run() {
    loadApp();
    await prepare();
    checkForReportedErrors("while loading");
    let total = 0;
    for (const step of chatStreamSteps()) {
        const { sync, async } = await runStep(step);
        checkForReportedErrors(`in ${step.name}`);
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
