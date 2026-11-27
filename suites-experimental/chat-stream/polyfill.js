// A browser shim for running ChatStream-Octane in a JavaScript shell
// (SpiderMonkey's js, V8's d8). It implements the parts of the web platform
// the app and Octane touch: a DOM tree whose links are accessors on
// Node.prototype, as Octane reads them, an HTML parser for Octane's minified
// templates, selectors, events with capture and bubble phases, a timer queue,
// animation frames, ResizeObserver over an approximate layout, and storage.
//
// It is not a browser. There is no style, layout or paint: an element's box
// is a deterministic approximation (see "Layout"), which only the composer's
// ResizeObservers and the scroller's scrollHeight read. CSS animations never
// run, so getAnimations() returns none.

(function () {
    "use strict";

    const g = globalThis;
    if (g.document)
        return;

    // ------------------------------------------------------------------
    // Shell basics

    if (typeof g.console === "undefined")
        g.console = {};
    for (const name of ["log", "info", "warn", "error", "debug"]) {
        if (typeof g.console[name] !== "function")
            g.console[name] = (...args) => print(args.map(String).join(" "));
    }

    // Errors the page reports (uncaught in a task or an event listener). The
    // runner checks these so that a broken run fails instead of timing less
    // work.
    const reportedErrors = [];
    function reportException(error) {
        reportedErrors.push(error);
        print(error && error.stack ? `${error}\n${error.stack}` : String(error));
    }
    g.__shellReportedErrors = reportedErrors;
    g.reportError = reportException;

    // ------------------------------------------------------------------
    // Tasks and timers
    //
    // Timers run in order of a virtual due time, so a 250 ms debounce runs
    // after every 0 ms task queued before it, as in a browser, without the
    // shell waiting. Each task runs from its own native setTimeout callback, so
    // the shell drains microtasks between tasks. (SpiderMonkey's setTimeout
    // runs callbacks in FIFO order and ignores the delay.)

    const nativeSetTimeout = g.setTimeout;
    if (typeof nativeSetTimeout !== "function")
        throw new Error("This shell has no setTimeout; the shim needs one to run tasks.");

    let virtualNow = 0;
    let taskSequence = 0;
    let pumpScheduled = false;
    const taskHeap = [];
    const liveTimers = new Map();

    function heapLess(a, b) {
        return a.due < b.due || (a.due === b.due && a.sequence < b.sequence);
    }
    function heapPush(task) {
        taskHeap.push(task);
        let i = taskHeap.length - 1;
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (!heapLess(taskHeap[i], taskHeap[parent]))
                break;
            [taskHeap[i], taskHeap[parent]] = [taskHeap[parent], taskHeap[i]];
            i = parent;
        }
    }
    function heapPop() {
        const top = taskHeap[0];
        const last = taskHeap.pop();
        if (taskHeap.length) {
            taskHeap[0] = last;
            let i = 0;
            for (;;) {
                const left = 2 * i + 1;
                const right = left + 1;
                let smallest = i;
                if (left < taskHeap.length && heapLess(taskHeap[left], taskHeap[smallest]))
                    smallest = left;
                if (right < taskHeap.length && heapLess(taskHeap[right], taskHeap[smallest]))
                    smallest = right;
                if (smallest === i)
                    break;
                [taskHeap[i], taskHeap[smallest]] = [taskHeap[smallest], taskHeap[i]];
                i = smallest;
            }
        }
        return top;
    }

    function runNextTask() {
        pumpScheduled = false;
        let task;
        do
            task = taskHeap.length ? heapPop() : null;
        while (task && task.cancelled);
        if (task) {
            if (task.due > virtualNow)
                virtualNow = task.due;
            if (task.id !== undefined)
                liveTimers.delete(task.id);
            try {
                task.callback(...task.args);
            } catch (error) {
                reportException(error);
            }
        }
        schedulePump();
    }
    function schedulePump() {
        if (pumpScheduled || !taskHeap.length)
            return;
        pumpScheduled = true;
        nativeSetTimeout(runNextTask, 0);
    }

    // Set once the page is unloaded (see __shellShutdown below).
    let shutDown = false;

    function queueTask(delay, callback, args = []) {
        const task = { due: virtualNow + Math.max(0, Number(delay) || 0), sequence: taskSequence++, callback, args, cancelled: false, id: undefined };
        if (shutDown) {
            task.cancelled = true;
        } else {
            heapPush(task);
            schedulePump();
        }
        return task;
    }

    let nextTimerId = 1;
    g.setTimeout = function setTimeout(callback, delay = 0, ...args) {
        if (typeof callback !== "function")
            throw new TypeError("setTimeout needs a function");
        const task = queueTask(delay, callback, args);
        task.id = nextTimerId++;
        liveTimers.set(task.id, task);
        return task.id;
    };
    g.clearTimeout = function clearTimeout(id) {
        const task = liveTimers.get(id);
        if (task) {
            task.cancelled = true;
            liveTimers.delete(id);
        }
    };
    g.setInterval = function setInterval(callback, delay = 0, ...args) {
        const id = nextTimerId++;
        const repeat = () => {
            const task = queueTask(delay, () => {
                repeat();
                callback(...args);
            });
            task.id = id;
            liveTimers.set(id, task);
        };
        repeat();
        return id;
    };
    g.clearInterval = g.clearTimeout;

    if (typeof g.queueMicrotask !== "function")
        g.queueMicrotask = (callback) => void Promise.resolve().then(callback).catch(reportException);

    // ------------------------------------------------------------------
    // Animation frames and rendering updates
    //
    // A frame is a task at the next 16 ms boundary of the virtual clock. It
    // runs the animation frame callbacks, then delivers ResizeObserver
    // notifications, as a browser's rendering update does. A frame is
    // scheduled when a callback is requested, or when the DOM changes while a
    // ResizeObserver observes something.

    // A browser performs a microtask checkpoint after each frame and observer
    // callback. SpiderMonkey's shell can drain the job queue on demand, and
    // d8 can with --allow-natives-syntax; otherwise microtasks only drain
    // between tasks.
    let microtaskCheckpoint = () => {};
    if (typeof g.drainJobQueue === "function") {
        microtaskCheckpoint = g.drainJobQueue;
    } else {
        try {
            microtaskCheckpoint = new Function("%PerformMicrotaskCheckpoint();");
        } catch {
            // Not d8, or natives syntax is off.
        }
    }

    const FRAME_INTERVAL = 16;
    let frameCallbacks = new Map();
    let nextFrameCallbackId = 1;
    let frameTask = null;

    function scheduleFrame() {
        if (frameTask)
            return;
        const due = (Math.floor(virtualNow / FRAME_INTERVAL) + 1) * FRAME_INTERVAL;
        frameTask = queueTask(due - virtualNow, runFrame);
    }
    function runFrame() {
        frameTask = null;
        const callbacks = frameCallbacks;
        frameCallbacks = new Map();
        const timestamp = virtualNow;
        for (const callback of callbacks.values()) {
            try {
                callback(timestamp);
            } catch (error) {
                reportException(error);
            }
            microtaskCheckpoint();
        }
        deliverResizeObservations();
    }
    g.requestAnimationFrame = function requestAnimationFrame(callback) {
        const id = nextFrameCallbackId++;
        frameCallbacks.set(id, callback);
        scheduleFrame();
        return id;
    };
    g.cancelAnimationFrame = function cancelAnimationFrame(id) {
        frameCallbacks.delete(id);
    };
    g.requestIdleCallback = (callback) => g.setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 50 }), 0);
    g.cancelIdleCallback = g.clearTimeout;

    // Called on every DOM, attribute and value change.
    function renderingChanged() {
        if (activeResizeObservers.size)
            scheduleFrame();
    }

    // ------------------------------------------------------------------
    // MessageChannel: each message is delivered in its own task.

    class MessagePort {
        constructor() {
            this.onmessage = null;
            this._other = null;
            this._closed = false;
            this._listeners = [];
        }
        postMessage(data) {
            const target = this._other;
            queueTask(0, () => {
                if (target._closed)
                    return;
                const event = new MessageEvent("message", { data });
                if (typeof target.onmessage === "function")
                    target.onmessage(event);
                for (const listener of target._listeners.slice()) {
                    if (listener.once)
                        target._listeners.splice(target._listeners.indexOf(listener), 1);
                    listener.callback.call(target, event);
                }
            });
        }
        addEventListener(type, callback, options) {
            if (type === "message" && callback)
                this._listeners.push({ callback, once: !!(options && options.once) });
        }
        removeEventListener(type, callback) {
            this._listeners = this._listeners.filter((listener) => listener.callback !== callback);
        }
        start() {}
        close() {
            this._closed = true;
        }
    }
    g.MessageChannel = class MessageChannel {
        constructor() {
            this.port1 = new MessagePort();
            this.port2 = new MessagePort();
            this.port1._other = this.port2;
            this.port2._other = this.port1;
        }
    };
    g.MessagePort = MessagePort;

    // ------------------------------------------------------------------
    // Events

    const NONE = 0;
    const CAPTURING_PHASE = 1;
    const AT_TARGET = 2;
    const BUBBLING_PHASE = 3;

    class Event {
        constructor(type, init) {
            if (arguments.length === 0)
                throw new TypeError("Event constructor needs a type");
            this._type = String(type);
            this._bubbles = !!(init && init.bubbles);
            this._cancelable = !!(init && init.cancelable);
            this._composed = !!(init && init.composed);
            this._target = null;
            this._currentTarget = null;
            this._eventPhase = NONE;
            this._canceled = false;
            this._stop = false;
            this._stopImmediate = false;
            this._dispatching = false;
            this._path = null;
            this._timeStamp = g.performance.now();
        }
        get type() {
            return this._type;
        }
        get bubbles() {
            return this._bubbles;
        }
        get cancelable() {
            return this._cancelable;
        }
        get composed() {
            return this._composed;
        }
        get target() {
            return this._target;
        }
        get srcElement() {
            return this._target;
        }
        get currentTarget() {
            return this._currentTarget;
        }
        get eventPhase() {
            return this._eventPhase;
        }
        get defaultPrevented() {
            return this._canceled;
        }
        get returnValue() {
            return !this._canceled;
        }
        set returnValue(value) {
            if (!value)
                this.preventDefault();
        }
        get cancelBubble() {
            return this._stop;
        }
        set cancelBubble(value) {
            if (value)
                this._stop = true;
        }
        get isTrusted() {
            return false;
        }
        get timeStamp() {
            return this._timeStamp;
        }
        preventDefault() {
            if (this._cancelable)
                this._canceled = true;
        }
        stopPropagation() {
            this._stop = true;
        }
        stopImmediatePropagation() {
            this._stop = true;
            this._stopImmediate = true;
        }
        composedPath() {
            return this._dispatching && this._path ? this._path.slice() : [];
        }
        initEvent(type, bubbles = false, cancelable = false) {
            if (this._dispatching)
                return;
            this._type = String(type);
            this._bubbles = !!bubbles;
            this._cancelable = !!cancelable;
            this._stop = this._stopImmediate = this._canceled = false;
            this._target = null;
        }
    }
    Event.NONE = NONE;
    Event.CAPTURING_PHASE = CAPTURING_PHASE;
    Event.AT_TARGET = AT_TARGET;
    Event.BUBBLING_PHASE = BUBBLING_PHASE;

    class CustomEvent extends Event {
        constructor(type, init) {
            super(type, init);
            this.detail = init && init.detail !== undefined ? init.detail : null;
        }
    }
    class MessageEvent extends Event {
        constructor(type, init) {
            super(type, init);
            this.data = init && init.data !== undefined ? init.data : null;
        }
    }
    class ErrorEvent extends Event {
        constructor(type, init = {}) {
            super(type, init);
            this.message = init.message ?? "";
            this.error = init.error ?? null;
        }
    }
    class UIEvent extends Event {
        constructor(type, init = {}) {
            super(type, init);
            this.view = init.view ?? null;
            this.detail = init.detail ?? 0;
            this.which = init.which ?? 0;
        }
    }
    function modifiers(event, init) {
        event.ctrlKey = !!init.ctrlKey;
        event.shiftKey = !!init.shiftKey;
        event.altKey = !!init.altKey;
        event.metaKey = !!init.metaKey;
    }
    class MouseEvent extends UIEvent {
        constructor(type, init = {}) {
            super(type, init);
            modifiers(this, init);
            this.button = init.button ?? 0;
            this.buttons = init.buttons ?? 0;
            this.clientX = this.x = this.pageX = this.offsetX = init.clientX ?? 0;
            this.clientY = this.y = this.pageY = this.offsetY = init.clientY ?? 0;
            this.screenX = init.screenX ?? 0;
            this.screenY = init.screenY ?? 0;
            this.relatedTarget = init.relatedTarget ?? null;
        }
        getModifierState(key) {
            return (key === "Control" && this.ctrlKey) || (key === "Shift" && this.shiftKey) || (key === "Alt" && this.altKey) || (key === "Meta" && this.metaKey);
        }
    }
    class PointerEvent extends MouseEvent {
        constructor(type, init = {}) {
            super(type, init);
            this.pointerId = init.pointerId ?? 0;
            this.pointerType = init.pointerType ?? "";
            this.isPrimary = !!init.isPrimary;
        }
    }
    class WheelEvent extends MouseEvent {
        constructor(type, init = {}) {
            super(type, init);
            this.deltaX = init.deltaX ?? 0;
            this.deltaY = init.deltaY ?? 0;
            this.deltaZ = init.deltaZ ?? 0;
            this.deltaMode = init.deltaMode ?? 0;
        }
    }
    class KeyboardEvent extends UIEvent {
        constructor(type, init = {}) {
            super(type, init);
            modifiers(this, init);
            this.key = init.key ?? "";
            this.code = init.code ?? "";
            this.location = init.location ?? 0;
            this.repeat = !!init.repeat;
            this.isComposing = !!init.isComposing;
            this.keyCode = init.keyCode ?? 0;
            this.charCode = init.charCode ?? 0;
        }
        getModifierState(key) {
            return MouseEvent.prototype.getModifierState.call(this, key);
        }
    }
    class InputEvent extends UIEvent {
        constructor(type, init = {}) {
            super(type, init);
            this.data = init.data ?? null;
            this.inputType = init.inputType ?? "";
            this.isComposing = !!init.isComposing;
            this.dataTransfer = init.dataTransfer ?? null;
        }
        getTargetRanges() {
            return [];
        }
    }
    class FocusEvent extends UIEvent {
        constructor(type, init = {}) {
            super(type, init);
            this.relatedTarget = init.relatedTarget ?? null;
        }
    }
    class CompositionEvent extends UIEvent {
        constructor(type, init = {}) {
            super(type, init);
            this.data = init.data ?? "";
        }
    }
    class SubmitEvent extends Event {
        constructor(type, init = {}) {
            super(type, init);
            this.submitter = init.submitter ?? null;
        }
    }
    class AnimationEvent extends Event {
        constructor(type, init = {}) {
            super(type, init);
            this.animationName = init.animationName ?? "";
            this.elapsedTime = init.elapsedTime ?? 0;
            this.pseudoElement = init.pseudoElement ?? "";
        }
    }
    class TransitionEvent extends Event {
        constructor(type, init = {}) {
            super(type, init);
            this.propertyName = init.propertyName ?? "";
            this.elapsedTime = init.elapsedTime ?? 0;
            this.pseudoElement = init.pseudoElement ?? "";
        }
    }
    Object.assign(g, { Event, CustomEvent, MessageEvent, ErrorEvent, UIEvent, MouseEvent, PointerEvent, WheelEvent, KeyboardEvent, InputEvent, FocusEvent, CompositionEvent, SubmitEvent, AnimationEvent, TransitionEvent });

    // Listeners live in a map keyed by target, so that the window (the global
    // object) can be a target without being an EventTarget instance.
    const listenerMaps = new WeakMap();

    function captureOption(options) {
        return typeof options === "boolean" ? options : !!(options && options.capture);
    }

    class EventTarget {
        addEventListener(type, callback, options) {
            if (callback === null || callback === undefined)
                return;
            const capture = captureOption(options);
            let map = listenerMaps.get(this);
            if (!map)
                listenerMaps.set(this, map = new Map());
            let list = map.get(type);
            if (!list)
                map.set(type, list = []);
            for (const entry of list) {
                if (entry.callback === callback && entry.capture === capture)
                    return;
            }

            list.push({ callback, capture, once: !!(options && typeof options === "object" && options.once), removed: false });
        }
        removeEventListener(type, callback, options) {
            const map = listenerMaps.get(this);
            const list = map && map.get(type);
            if (!list)
                return;
            const capture = captureOption(options);
            const index = list.findIndex((entry) => entry.callback === callback && entry.capture === capture);
            if (index !== -1) {
                list[index].removed = true;
                list.splice(index, 1);
            }
        }
        dispatchEvent(event) {
            return dispatch(this, event);
        }
    }
    g.EventTarget = EventTarget;

    function eventParent(target) {
        if (target === g)
            return null;
        if (target === g.document)
            return g;
        return target._parent;
    }

    function invokeListeners(target, event, phase) {
        const map = listenerMaps.get(target);
        const list = map && map.get(event._type);
        if (!list || !list.length)
            return;
        event._currentTarget = target;
        for (const entry of list.slice()) {
            if (entry.removed)
                continue;
            if (phase === CAPTURING_PHASE && !entry.capture)
                continue;
            if (phase === BUBBLING_PHASE && entry.capture)
                continue;
            if (entry.once)
                target.removeEventListener(event._type, entry.callback, entry.capture);
            try {
                if (typeof entry.callback === "function")
                    entry.callback.call(target, event);
                else
                    entry.callback.handleEvent(event);
            } catch (error) {
                reportException(error);
            }
            if (event._stopImmediate)
                return;
        }
    }

    function dispatch(target, event) {
        if (event._dispatching)
            throw new Error("InvalidStateError: the event is already being dispatched");
        event._dispatching = true;
        event._target = target;
        const path = [];
        for (let node = target; node; node = eventParent(node))
            path.push(node);
        event._path = path;

        event._eventPhase = CAPTURING_PHASE;
        for (let i = path.length - 1; i > 0 && !event._stop; i--)
            invokeListeners(path[i], event, CAPTURING_PHASE);
        if (!event._stop) {
            event._eventPhase = AT_TARGET;
            invokeListeners(target, event, CAPTURING_PHASE);
            if (!event._stop)
                invokeListeners(target, event, BUBBLING_PHASE);
        }
        if (event._bubbles) {
            event._eventPhase = BUBBLING_PHASE;
            for (let i = 1; i < path.length && !event._stop; i++)
                invokeListeners(path[i], event, BUBBLING_PHASE);
        }

        event._eventPhase = NONE;
        event._currentTarget = null;
        event._dispatching = false;
        event._path = null;
        event._stop = event._stopImmediate = false;
        return !event._canceled;
    }

    // ------------------------------------------------------------------
    // Nodes
    //
    // The tree's links are private fields with accessors on Node.prototype,
    // as in a browser. Octane reads parentNode, firstChild and nextSibling
    // through the prototype's getters.

    const ELEMENT_NODE = 1;
    const TEXT_NODE = 3;
    const COMMENT_NODE = 8;
    const DOCUMENT_NODE = 9;
    const DOCUMENT_FRAGMENT_NODE = 11;

    class Node extends EventTarget {
        constructor() {
            super();
            this._parent = null;
            this._first = null;
            this._last = null;
            this._prev = null;
            this._next = null;
        }
        get parentNode() {
            return this._parent;
        }
        get parentElement() {
            const parent = this._parent;
            return parent && parent.nodeType === ELEMENT_NODE ? parent : null;
        }
        get firstChild() {
            return this._first;
        }
        get lastChild() {
            return this._last;
        }
        get previousSibling() {
            return this._prev;
        }
        get nextSibling() {
            return this._next;
        }
        get childNodes() {
            const result = [];
            for (let child = this._first; child; child = child._next)
                result.push(child);
            return result;
        }
        hasChildNodes() {
            return this._first !== null;
        }
        get ownerDocument() {
            return g.document;
        }
        get isConnected() {
            let node = this;
            while (node._parent)
                node = node._parent;
            return node === g.document;
        }
        getRootNode() {
            let node = this;
            while (node._parent)
                node = node._parent;
            return node;
        }
        contains(other) {
            for (let node = other; node; node = node._parent) {
                if (node === this)
                    return true;
            }

            return false;
        }
        get nodeValue() {
            return null;
        }
        set nodeValue(value) {}
        get textContent() {
            let text = "";
            for (let child = this._first; child; child = child._next) {
                if (child.nodeType === TEXT_NODE || child.nodeType === ELEMENT_NODE)
                    text += child.textContent;
            }

            return text;
        }
        set textContent(value) {
            this._removeAllChildren();
            const text = value === null || value === undefined ? "" : String(value);
            if (text !== "")
                this._insert(new Text(text), null);
        }

        appendChild(child) {
            return this.insertBefore(child, null);
        }
        insertBefore(child, reference) {
            if (reference === undefined)
                reference = null;
            if (reference !== null && reference._parent !== this)
                throw new Error("NotFoundError: the reference node is not a child of this node");
            if (child === reference)
                reference = child._next;
            if (child.nodeType === DOCUMENT_FRAGMENT_NODE) {
                while (child._first)
                    this._insert(child._first, reference);
                return child;
            }
            for (let node = this; node; node = node._parent) {
                if (node === child)
                    throw new Error("HierarchyRequestError: a node can't contain itself");
            }

            this._insert(child, reference);
            return child;
        }
        _insert(child, reference) {
            if (child._parent)
                child._parent._unlink(child);
            child._parent = this;
            child._next = reference;
            if (reference) {
                child._prev = reference._prev;
                reference._prev = child;
            } else {
                child._prev = this._last;
                this._last = child;
            }
            if (child._prev)
                child._prev._next = child;
            else
                this._first = child;
            renderingChanged();
            if (child.nodeType === ELEMENT_NODE && child.localName === "script")
                runScriptElement(child);
        }
        _unlink(child) {
            if (child._prev)
                child._prev._next = child._next;
            else
                this._first = child._next;
            if (child._next)
                child._next._prev = child._prev;
            else
                this._last = child._prev;
            child._parent = child._prev = child._next = null;
            if (focusedElement && child.contains(focusedElement))
                focusedElement = null;
            renderingChanged();
        }
        _removeAllChildren() {
            while (this._last)
                this._unlink(this._last);
        }
        removeChild(child) {
            if (!child || child._parent !== this)
                throw new Error("NotFoundError: the node is not a child of this node");
            this._unlink(child);
            return child;
        }
        replaceChild(newChild, oldChild) {
            if (oldChild._parent !== this)
                throw new Error("NotFoundError: the node is not a child of this node");
            const next = oldChild._next === newChild ? newChild._next : oldChild._next;
            this._unlink(oldChild);
            this.insertBefore(newChild, next);
            return oldChild;
        }

        // ChildNode and ParentNode mixins.
        remove() {
            if (this._parent)
                this._parent._unlink(this);
        }
        before(...nodes) {
            const parent = this._parent;
            if (!parent)
                return;
            const fragment = nodesToFragment(nodes);
            parent.insertBefore(fragment, this);
        }
        after(...nodes) {
            const parent = this._parent;
            if (!parent)
                return;
            const fragment = nodesToFragment(nodes);
            parent.insertBefore(fragment, this._next);
        }
        replaceWith(...nodes) {
            const parent = this._parent;
            if (!parent)
                return;
            const next = this._next;
            const fragment = nodesToFragment(nodes);
            this.remove();
            parent.insertBefore(fragment, next && next._parent === parent ? next : null);
        }
        append(...nodes) {
            this.insertBefore(nodesToFragment(nodes), null);
        }
        prepend(...nodes) {
            this.insertBefore(nodesToFragment(nodes), this._first);
        }
        replaceChildren(...nodes) {
            const fragment = nodesToFragment(nodes);
            this._removeAllChildren();
            this.insertBefore(fragment, null);
        }

        cloneNode(deep = false) {
            const clone = this._cloneSelf();
            if (deep) {
                for (let child = this._first; child; child = child._next)
                    clone._insert(child.cloneNode(true), null);
            }

            return clone;
        }
        isEqualNode(other) {
            return !!other && serialize(this) === serialize(other);
        }
        isSameNode(other) {
            return this === other;
        }
        compareDocumentPosition(other) {
            if (other === this)
                return 0;
            const ancestors = (node) => {
                const chain = [];
                for (; node; node = node._parent)
                    chain.unshift(node);
                return chain;
            };
            const a = ancestors(this);
            const b = ancestors(other);
            if (a[0] !== b[0])
                return Node.DOCUMENT_POSITION_DISCONNECTED | Node.DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC | Node.DOCUMENT_POSITION_PRECEDING;
            let i = 0;
            while (i < a.length && i < b.length && a[i] === b[i])
                i++;
            if (i === a.length)
                return Node.DOCUMENT_POSITION_CONTAINED_BY | Node.DOCUMENT_POSITION_FOLLOWING;
            if (i === b.length)
                return Node.DOCUMENT_POSITION_CONTAINS | Node.DOCUMENT_POSITION_PRECEDING;
            for (let node = a[i]._next; node; node = node._next) {
                if (node === b[i])
                    return Node.DOCUMENT_POSITION_FOLLOWING;
            }

            return Node.DOCUMENT_POSITION_PRECEDING;
        }
    }
    Object.assign(Node, {
        ELEMENT_NODE,
        ATTRIBUTE_NODE: 2,
        TEXT_NODE,
        CDATA_SECTION_NODE: 4,
        PROCESSING_INSTRUCTION_NODE: 7,
        COMMENT_NODE,
        DOCUMENT_NODE,
        DOCUMENT_TYPE_NODE: 10,
        DOCUMENT_FRAGMENT_NODE,
        DOCUMENT_POSITION_DISCONNECTED: 1,
        DOCUMENT_POSITION_PRECEDING: 2,
        DOCUMENT_POSITION_FOLLOWING: 4,
        DOCUMENT_POSITION_CONTAINS: 8,
        DOCUMENT_POSITION_CONTAINED_BY: 16,
        DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC: 32,
    });
    for (const [name, value] of Object.entries(Node)) {
        if (typeof value === "number")
            Object.defineProperty(Node.prototype, name, { value });
    }

    g.Node = Node;

    function nodesToFragment(nodes) {
        const fragment = new DocumentFragment();
        for (const node of nodes)
            fragment.appendChild(typeof node === "object" && node !== null ? node : new Text(String(node)));
        return fragment;
    }

    class CharacterData extends Node {
        constructor(data) {
            super();
            this._data = data;
        }
        get data() {
            return this._data;
        }
        set data(value) {
            this._data = value === null ? "" : String(value);
            renderingChanged();
        }
        get nodeValue() {
            return this._data;
        }
        set nodeValue(value) {
            this.data = value;
        }
        get textContent() {
            return this._data;
        }
        set textContent(value) {
            this.data = value;
        }
        get length() {
            return this._data.length;
        }
        get previousElementSibling() {
            return previousElement(this._prev);
        }
        get nextElementSibling() {
            return nextElement(this._next);
        }
        appendData(data) {
            this.data = this._data + data;
        }
        substringData(offset, count) {
            return this._data.substr(offset, count);
        }
    }
    class Text extends CharacterData {
        constructor(data = "") {
            super(String(data));
        }
        get nodeType() {
            return TEXT_NODE;
        }
        get nodeName() {
            return "#text";
        }
        get wholeText() {
            return this._data;
        }
        _cloneSelf() {
            return new Text(this._data);
        }
        splitText(offset) {
            const tail = new Text(this._data.slice(offset));
            this.data = this._data.slice(0, offset);
            if (this._parent)
                this._parent.insertBefore(tail, this._next);
            return tail;
        }
    }
    class Comment extends CharacterData {
        constructor(data = "") {
            super(String(data));
        }
        get nodeType() {
            return COMMENT_NODE;
        }
        get nodeName() {
            return "#comment";
        }
        _cloneSelf() {
            return new Comment(this._data);
        }
    }
    class DocumentFragment extends Node {
        get nodeType() {
            return DOCUMENT_FRAGMENT_NODE;
        }
        get nodeName() {
            return "#document-fragment";
        }
        _cloneSelf() {
            return new DocumentFragment();
        }
        get children() {
            return elementChildren(this);
        }
        get firstElementChild() {
            return nextElement(this._first);
        }
        get childElementCount() {
            return elementChildren(this).length;
        }
        getElementById(id) {
            return findFirst(this, (element) => element.getAttribute("id") === id);
        }
        querySelector(selector) {
            return querySelectorIn(this, selector);
        }
        querySelectorAll(selector) {
            return querySelectorAllIn(this, selector);
        }
    }
    Object.assign(g, { CharacterData, Text, Comment, DocumentFragment });

    function previousElement(node) {
        while (node && node.nodeType !== ELEMENT_NODE)
            node = node._prev;
        return node;
    }
    function nextElement(node) {
        while (node && node.nodeType !== ELEMENT_NODE)
            node = node._next;
        return node;
    }
    function elementChildren(parent) {
        const result = [];
        for (let child = parent._first; child; child = child._next) {
            if (child.nodeType === ELEMENT_NODE)
                result.push(child);
        }

        return result;
    }

    // Calls visit for each element below root in tree order. Stops when visit
    // returns true.
    function walkElements(root, visit) {
        let node = root._first;
        while (node) {
            if (node.nodeType === ELEMENT_NODE) {
                if (visit(node))
                    return true;
                if (node._first) {
                    node = node._first;
                    continue;
                }
            }
            while (node && !node._next) {
                node = node._parent;
                if (node === root)
                    return false;
            }
            if (node)
                node = node._next;
        }
        return false;
    }
    function findFirst(root, predicate) {
        let found = null;
        walkElements(root, (element) => {
            if (predicate(element)) {
                found = element;
                return true;
            }
            return false;
        });
        return found;
    }

    // ------------------------------------------------------------------
    // Style declarations
    //
    // Only what Octane and the app use: setProperty, removeProperty,
    // getPropertyValue and cssText, kept in sync with the style attribute.

    class CSSStyleDeclaration {
        constructor(element) {
            this._element = element;
            this._properties = new Map();
        }
        _parse(text) {
            this._properties.clear();
            for (const declaration of String(text).split(";")) {
                const colon = declaration.indexOf(":");
                if (colon === -1)
                    continue;
                const name = declaration.slice(0, colon).trim();
                let value = declaration.slice(colon + 1).trim();
                let priority = "";
                if (/!\s*important$/i.test(value)) {
                    value = value.replace(/!\s*important$/i, "").trim();
                    priority = "important";
                }
                if (name)
                    this._properties.set(name.startsWith("--") ? name : name.toLowerCase(), { value, priority });
            }
        }
        _changed() {
            this._element._styleAttributeStale = true;
            renderingChanged();
        }
        get cssText() {
            let text = "";
            for (const [name, { value, priority }] of this._properties)
                text += `${text ? " " : ""}${name}: ${value}${priority ? " !important" : ""};`;
            return text;
        }
        set cssText(text) {
            this._parse(text);
            this._changed();
        }
        get length() {
            return this._properties.size;
        }
        item(index) {
            return [...this._properties.keys()][index] ?? "";
        }
        getPropertyValue(name) {
            const entry = this._properties.get(name);
            return entry ? entry.value : "";
        }
        getPropertyPriority(name) {
            const entry = this._properties.get(name);
            return entry ? entry.priority : "";
        }
        setProperty(name, value, priority = "") {
            if (value === null || value === "") {
                this.removeProperty(name);
                return;
            }
            this._properties.set(name, { value: String(value), priority: priority ? "important" : "" });
            this._changed();
        }
        removeProperty(name) {
            const entry = this._properties.get(name);
            if (!entry)
                return "";
            this._properties.delete(name);
            this._changed();
            return entry.value;
        }
    }
    g.CSSStyleDeclaration = CSSStyleDeclaration;

    // ------------------------------------------------------------------
    // Elements

    const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
    const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

    class DOMTokenList {
        constructor(element, attribute) {
            this._element = element;
            this._attribute = attribute;
        }
        _tokens() {
            const value = this._element.getAttribute(this._attribute);
            return value ? value.split(/\s+/).filter(Boolean) : [];
        }
        _set(tokens) {
            this._element.setAttribute(this._attribute, tokens.join(" "));
        }
        get length() {
            return this._tokens().length;
        }
        get value() {
            return this._element.getAttribute(this._attribute) ?? "";
        }
        item(index) {
            return this._tokens()[index] ?? null;
        }
        contains(token) {
            return this._tokens().includes(token);
        }
        add(...tokens) {
            const current = this._tokens();
            for (const token of tokens) {
                if (!current.includes(token))
                    current.push(token);
            }

            this._set(current);
        }
        remove(...tokens) {
            this._set(this._tokens().filter((token) => !tokens.includes(token)));
        }
        toggle(token, force) {
            const present = this.contains(token);
            const next = force === undefined ? !present : !!force;
            if (next !== present) {
                if (next)
                    this.add(token);
                else
                    this.remove(token);
            }
            return next;
        }
        replace(oldToken, newToken) {
            const tokens = this._tokens();
            const index = tokens.indexOf(oldToken);
            if (index === -1)
                return false;
            tokens[index] = newToken;
            this._set(tokens);
            return true;
        }
        [Symbol.iterator]() {
            return this._tokens()[Symbol.iterator]();
        }
        toString() {
            return this.value;
        }
    }
    g.DOMTokenList = DOMTokenList;

    class Element extends Node {
        constructor(localName, namespaceURI = HTML_NAMESPACE) {
            super();
            this._localName = localName;
            this._namespace = namespaceURI;
            this._attributes = new Map();
            this._style = null;
            this._styleAttributeStale = false;
            this._classList = null;
            this._scrollTop = 0;
            this._scrollLeft = 0;
        }
        get nodeType() {
            return ELEMENT_NODE;
        }
        get localName() {
            return this._localName;
        }
        get namespaceURI() {
            return this._namespace;
        }
        get tagName() {
            return this._namespace === HTML_NAMESPACE ? this._localName.toUpperCase() : this._localName;
        }
        get nodeName() {
            return this.tagName;
        }
        _cloneSelf() {
            const clone = createElement(this._localName, this._namespace);
            for (const [name, value] of this._attributes)
                clone._attributes.set(name, value);
            if (this._style) {
                const style = this.getAttribute("style");
                if (style !== null)
                    clone._attributes.set("style", style);
            }
            return clone;
        }

        // Attributes
        _normalizeName(name) {
            name = String(name);
            return this._namespace === HTML_NAMESPACE ? name.toLowerCase() : name;
        }
        _syncStyleAttribute() {
            if (this._styleAttributeStale) {
                this._styleAttributeStale = false;
                const text = this._style.cssText;
                if (text || this._attributes.has("style"))
                    this._attributes.set("style", text);
            }
        }
        getAttribute(name) {
            name = this._normalizeName(name);
            if (name === "style" && this._style)
                this._syncStyleAttribute();
            const value = this._attributes.get(name);
            return value === undefined ? null : value;
        }
        getAttributeNS(namespace, name) {
            return this.getAttribute(name);
        }
        setAttribute(name, value) {
            name = this._normalizeName(name);
            value = String(value);
            this._attributes.set(name, value);
            if (name === "style" && this._style) {
                this._style._parse(value);
                this._styleAttributeStale = false;
            }
            renderingChanged();
        }
        setAttributeNS(namespace, qualifiedName, value) {
            this.setAttribute(qualifiedName, value);
        }
        removeAttribute(name) {
            name = this._normalizeName(name);
            if (name === "style" && this._style) {
                this._style._properties.clear();
                this._styleAttributeStale = false;
            }
            if (this._attributes.delete(name))
                renderingChanged();
        }
        removeAttributeNS(namespace, name) {
            this.removeAttribute(name);
        }
        hasAttribute(name) {
            name = this._normalizeName(name);
            if (name === "style" && this._style)
                this._syncStyleAttribute();
            return this._attributes.has(name);
        }
        hasAttributes() {
            return this._attributes.size > 0 || !!(this._style && this._style.length);
        }
        toggleAttribute(name, force) {
            const present = this.hasAttribute(name);
            const next = force === undefined ? !present : !!force;
            if (next && !present)
                this.setAttribute(name, "");
            else if (!next && present)
                this.removeAttribute(name);
            return next;
        }
        getAttributeNames() {
            if (this._style)
                this._syncStyleAttribute();
            return [...this._attributes.keys()];
        }
        get attributes() {
            return this.getAttributeNames().map((name) => ({ name, localName: name, value: this._attributes.get(name), namespaceURI: null }));
        }

        get id() {
            return this.getAttribute("id") ?? "";
        }
        set id(value) {
            this.setAttribute("id", value);
        }
        get className() {
            return this.getAttribute("class") ?? "";
        }
        set className(value) {
            this.setAttribute("class", value);
        }
        get classList() {
            return this._classList || (this._classList = new DOMTokenList(this, "class"));
        }
        get dataset() {
            const element = this;
            const attributeName = (property) => `data-${String(property).replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
            return new Proxy(
                {},
                {
                    get: (target, property) => typeof property === "string" ? element.getAttribute(attributeName(property)) ?? undefined : undefined,
                    set: (target, property, value) => {
                        element.setAttribute(attributeName(property), value);
                        return true;
                    },
                    has: (target, property) => element.hasAttribute(attributeName(property)),
                    deleteProperty: (target, property) => {
                        element.removeAttribute(attributeName(property));
                        return true;
                    },
                }
            );
        }
        get style() {
            if (!this._style) {
                this._style = new CSSStyleDeclaration(this);
                const text = this._attributes.get("style");
                if (text !== undefined)
                    this._style._parse(text);
            }
            return this._style;
        }
        set style(value) {
            this.style.cssText = value;
        }
        get hidden() {
            return this.hasAttribute("hidden");
        }
        set hidden(value) {
            this.toggleAttribute("hidden", !!value);
        }
        get title() {
            return this.getAttribute("title") ?? "";
        }
        set title(value) {
            this.setAttribute("title", value);
        }
        get tabIndex() {
            const value = this.getAttribute("tabindex");
            return value === null ? isFocusable(this) ? 0 : -1 : Number(value);
        }
        set tabIndex(value) {
            this.setAttribute("tabindex", String(value));
        }

        // Tree
        get children() {
            return elementChildren(this);
        }
        get childElementCount() {
            return elementChildren(this).length;
        }
        get firstElementChild() {
            return nextElement(this._first);
        }
        get lastElementChild() {
            return previousElement(this._last);
        }
        get previousElementSibling() {
            return previousElement(this._prev);
        }
        get nextElementSibling() {
            return nextElement(this._next);
        }
        get innerHTML() {
            let html = "";
            for (let child = this._first; child; child = child._next)
                html += serialize(child);
            return html;
        }
        set innerHTML(html) {
            this._removeAllChildren();
            parseHTML(String(html), this._contentRoot());
        }
        _contentRoot() {
            return this;
        }
        get outerHTML() {
            return serialize(this);
        }
        get innerText() {
            return this.textContent;
        }
        set innerText(value) {
            this.textContent = value;
        }
        insertAdjacentHTML(position, html) {
            const fragment = new DocumentFragment();
            parseHTML(String(html), fragment);
            this._insertAdjacent(position, fragment);
        }
        insertAdjacentElement(position, element) {
            this._insertAdjacent(position, element);
            return element;
        }
        insertAdjacentText(position, text) {
            this._insertAdjacent(position, new Text(text));
        }
        _insertAdjacent(position, node) {
            switch (String(position).toLowerCase()) {
                case "beforebegin":
                    if (this._parent)
                        this._parent.insertBefore(node, this);
                    break;
                case "afterbegin":
                    this.insertBefore(node, this._first);
                    break;
                case "beforeend":
                    this.insertBefore(node, null);
                    break;
                case "afterend":
                    if (this._parent)
                        this._parent.insertBefore(node, this._next);
                    break;
            }
        }

        // Selectors
        matches(selector) {
            return matchesSelector(this, compileSelector(selector));
        }
        webkitMatchesSelector(selector) {
            return this.matches(selector);
        }
        closest(selector) {
            const compiled = compileSelector(selector);
            for (let node = this; node && node.nodeType === ELEMENT_NODE; node = node._parent) {
                if (matchesSelector(node, compiled))
                    return node;
            }

            return null;
        }
        querySelector(selector) {
            return querySelectorIn(this, selector);
        }
        querySelectorAll(selector) {
            return querySelectorAllIn(this, selector);
        }
        getElementsByTagName(name) {
            const lower = String(name).toLowerCase();
            const result = [];
            walkElements(this, (element) => void ((lower === "*" || element._localName === lower) && result.push(element)));
            return result;
        }
        getElementsByClassName(names) {
            return querySelectorAllIn(
                this,
                String(names)
                    .trim()
                    .split(/\s+/)
                    .map((name) => `.${name}`)
                    .join("")
            );
        }

        // Focus and activation
        focus() {
            focusElement(this);
        }
        blur() {
            if (focusedElement === this)
                focusElement(null);
        }
        click() {
            if (this._clickInProgress || isDisabledControl(this))
                return;
            this._clickInProgress = true;
            try {
                const event = new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, view: g, detail: 0 });
                const notCanceled = dispatch(this, event);
                if (notCanceled)
                    activationBehavior(this, event);
            } finally {
                this._clickInProgress = false;
            }
        }

        // Layout (approximate, see "Layout" below)
        getBoundingClientRect() {
            return boxOf(this);
        }
        getClientRects() {
            return [boxOf(this)];
        }
        get offsetWidth() {
            return boxOf(this).width;
        }
        get offsetHeight() {
            return boxOf(this).height;
        }
        get offsetTop() {
            return 0;
        }
        get offsetLeft() {
            return 0;
        }
        get offsetParent() {
            return this._parent && this._parent.nodeType === ELEMENT_NODE ? this._parent : null;
        }
        get clientWidth() {
            return boxOf(this).width;
        }
        get clientHeight() {
            return boxOf(this).height;
        }
        get clientTop() {
            return 0;
        }
        get clientLeft() {
            return 0;
        }
        get scrollWidth() {
            return boxOf(this).width;
        }
        get scrollHeight() {
            return contentHeight(this);
        }
        get scrollTop() {
            return this._scrollTop;
        }
        set scrollTop(value) {
            const max = Math.max(0, this.scrollHeight - this.clientHeight);
            this._scrollTop = Math.min(max, Math.max(0, Number(value) || 0));
        }
        get scrollLeft() {
            return this._scrollLeft;
        }
        set scrollLeft(value) {
            this._scrollLeft = Math.max(0, Number(value) || 0);
        }
        scrollTo(x, y) {
            if (typeof x === "object" && x !== null) {
                if ("top" in x)
                    this.scrollTop = x.top;
                if ("left" in x)
                    this.scrollLeft = x.left;
            } else {
                this.scrollLeft = x;
                this.scrollTop = y;
            }
        }
        scrollBy(x, y) {
            if (typeof x === "object" && x !== null)
                this.scrollTo({ top: this._scrollTop + (x.top || 0), left: this._scrollLeft + (x.left || 0) });
            else
                this.scrollTo(this._scrollLeft + x, this._scrollTop + y);
        }
        scrollIntoView() {}

        // No CSS animations or transitions run in the shell.
        getAnimations() {
            return [];
        }
        animate() {
            return { finished: Promise.resolve(), finish() {}, cancel() {}, play() {}, pause() {}, addEventListener() {}, onfinish: null };
        }

        get shadowRoot() {
            return null;
        }
    }
    g.Element = Element;

    class HTMLElement extends Element {
        get dir() {
            return this.getAttribute("dir") ?? "";
        }
        set dir(value) {
            this.setAttribute("dir", value);
        }
        get lang() {
            return this.getAttribute("lang") ?? "";
        }
        set lang(value) {
            this.setAttribute("lang", value);
        }
        get contentEditable() {
            return this.getAttribute("contenteditable") ?? "inherit";
        }
        set contentEditable(value) {
            this.setAttribute("contenteditable", value);
        }
        get isContentEditable() {
            for (let node = this; node && node.nodeType === ELEMENT_NODE; node = node._parent) {
                const value = node.getAttribute("contenteditable");
                if (value === "" || value === "true" || value === "plaintext-only")
                    return true;
                if (value === "false")
                    return false;
            }
            return false;
        }
    }

    function reflectString(constructor, property, attribute = property.toLowerCase(), fallback = "") {
        Object.defineProperty(constructor.prototype, property, {
            get() {
                return this.getAttribute(attribute) ?? fallback;
            },
            set(value) {
                this.setAttribute(attribute, value);
            },
            configurable: true,
        });
    }
    function reflectBoolean(constructor, property, attribute = property.toLowerCase()) {
        Object.defineProperty(constructor.prototype, property, {
            get() {
                return this.hasAttribute(attribute);
            },
            set(value) {
                this.toggleAttribute(attribute, !!value);
            },
            configurable: true,
        });
    }

    function formOwner(element) {
        for (let node = element._parent; node; node = node._parent) {
            if (node.nodeType === ELEMENT_NODE && node._localName === "form")
                return node;
        }

        return null;
    }

    class HTMLButtonElement extends HTMLElement {
        get type() {
            const type = (this.getAttribute("type") ?? "").toLowerCase();
            return type === "button" || type === "reset" ? type : "submit";
        }
        set type(value) {
            this.setAttribute("type", value);
        }
        get form() {
            return formOwner(this);
        }
    }
    reflectBoolean(HTMLButtonElement, "disabled");
    reflectString(HTMLButtonElement, "name");
    reflectString(HTMLButtonElement, "value");

    // The value of a text control: its default value until script or the
    // user sets it, as in a browser.
    class TextControl extends HTMLElement {
        constructor(localName) {
            super(localName);
            this._value = null;
            this._selectionStart = 0;
            this._selectionEnd = 0;
            this._selectionDirection = "none";
        }
        get value() {
            return this._value === null ? this.defaultValue : this._value;
        }
        set value(value) {
            const next = value === null ? "" : String(value);
            const previous = this.value;
            this._value = next;
            if (next !== previous) {
                this._selectionStart = this._selectionEnd = next.length;
                renderingChanged();
            }
        }
        get form() {
            return formOwner(this);
        }
        get selectionStart() {
            return Math.min(this._selectionStart, this.value.length);
        }
        set selectionStart(value) {
            this.setSelectionRange(value, Math.max(value, this._selectionEnd));
        }
        get selectionEnd() {
            return Math.min(this._selectionEnd, this.value.length);
        }
        set selectionEnd(value) {
            this.setSelectionRange(Math.min(this._selectionStart, value), value);
        }
        get selectionDirection() {
            return this._selectionDirection;
        }
        setSelectionRange(start, end, direction = "none") {
            const length = this.value.length;
            end = Math.min(Math.max(0, Number(end) || 0), length);
            start = Math.min(Math.max(0, Number(start) || 0), end);
            this._selectionStart = start;
            this._selectionEnd = end;
            this._selectionDirection = direction;
        }
        select() {
            this.setSelectionRange(0, this.value.length);
        }
        setRangeText(text, start = this.selectionStart, end = this.selectionEnd) {
            const value = this.value;
            this.value = value.slice(0, start) + text + value.slice(end);
        }
    }
    class HTMLTextAreaElement extends TextControl {
        constructor() {
            super("textarea");
        }
        get type() {
            return "textarea";
        }
        get defaultValue() {
            return this.textContent;
        }
        set defaultValue(value) {
            this.textContent = value;
        }
        get rows() {
            return Number(this.getAttribute("rows") ?? 2) || 2;
        }
        set rows(value) {
            this.setAttribute("rows", value);
        }
        get textLength() {
            return this.value.length;
        }
        _cloneSelf() {
            const clone = super._cloneSelf();
            clone._value = this._value;
            return clone;
        }
    }
    reflectBoolean(HTMLTextAreaElement, "disabled");
    reflectBoolean(HTMLTextAreaElement, "readOnly", "readonly");
    reflectString(HTMLTextAreaElement, "placeholder");
    reflectString(HTMLTextAreaElement, "name");

    class HTMLInputElement extends TextControl {
        constructor() {
            super("input");
            this._checked = null;
        }
        get type() {
            const type = (this.getAttribute("type") ?? "text").toLowerCase();
            return type || "text";
        }
        set type(value) {
            this.setAttribute("type", value);
        }
        get defaultValue() {
            return this.getAttribute("value") ?? "";
        }
        set defaultValue(value) {
            this.setAttribute("value", value);
        }
        get checked() {
            return this._checked === null ? this.hasAttribute("checked") : this._checked;
        }
        set checked(value) {
            this._checked = !!value;
            renderingChanged();
        }
        get defaultChecked() {
            return this.hasAttribute("checked");
        }
        set defaultChecked(value) {
            this.toggleAttribute("checked", !!value);
        }
        _cloneSelf() {
            const clone = super._cloneSelf();
            clone._value = this._value;
            clone._checked = this._checked;
            return clone;
        }
    }
    reflectBoolean(HTMLInputElement, "disabled");
    reflectBoolean(HTMLInputElement, "readOnly", "readonly");
    reflectString(HTMLInputElement, "placeholder");
    reflectString(HTMLInputElement, "name");

    class HTMLFormElement extends HTMLElement {
        get elements() {
            const controls = querySelectorAllIn(this, "button, input, select, textarea");
            controls.namedItem = (name) => controls.find((control) => control.getAttribute("name") === name || control.getAttribute("id") === name) ?? null;
            return controls;
        }
        get length() {
            return this.elements.length;
        }
        requestSubmit(submitter = null) {
            submitForm(this, submitter);
        }
        submit() {}
        reset() {}
    }
    reflectString(HTMLFormElement, "action");
    reflectString(HTMLFormElement, "method", "method", "get");

    class HTMLTemplateElement extends HTMLElement {
        constructor() {
            super("template");
            this._content = new DocumentFragment();
        }
        get content() {
            return this._content;
        }
        _contentRoot() {
            return this._content;
        }
        get innerHTML() {
            let html = "";
            for (let child = this._content._first; child; child = child._next)
                html += serialize(child);
            return html;
        }
        set innerHTML(html) {
            this._content._removeAllChildren();
            parseHTML(String(html), this._content);
        }
        _cloneSelf() {
            return super._cloneSelf();
        }
        cloneNode(deep = false) {
            const clone = super.cloneNode(false);
            if (deep) {
                for (let child = this._content._first; child; child = child._next)
                    clone._content._insert(child.cloneNode(true), null);
            }

            return clone;
        }
    }
    class HTMLAnchorElement extends HTMLElement {}
    reflectString(HTMLAnchorElement, "href");
    class HTMLScriptElement extends HTMLElement {}
    reflectString(HTMLScriptElement, "src");
    reflectString(HTMLScriptElement, "type");
    class HTMLSelectElement extends HTMLElement {}
    class HTMLUnknownElement extends HTMLElement {}
    class SVGElement extends Element {}

    const htmlElementClasses = {
        button: HTMLButtonElement,
        textarea: HTMLTextAreaElement,
        input: HTMLInputElement,
        form: HTMLFormElement,
        template: HTMLTemplateElement,
        a: HTMLAnchorElement,
        script: HTMLScriptElement,
        select: HTMLSelectElement,
    };
    // Classes for instanceof checks; elements of these are plain HTMLElements.
    for (const name of [
        "HTMLDivElement",
        "HTMLSpanElement",
        "HTMLParagraphElement",
        "HTMLHeadingElement",
        "HTMLPreElement",
        "HTMLLIElement",
        "HTMLOListElement",
        "HTMLUListElement",
        "HTMLHRElement",
        "HTMLBodyElement",
        "HTMLHeadElement",
        "HTMLHtmlElement",
        "HTMLImageElement",
        "HTMLLabelElement",
        "HTMLIFrameElement",
        "HTMLOptionElement",
        "HTMLMediaElement",
        "HTMLVideoElement",
        "HTMLAudioElement",
        "HTMLCanvasElement",
        "HTMLStyleElement",
        "HTMLLinkElement",
    ])
        g[name] = class extends HTMLElement {};
    Object.assign(g, {
        HTMLElement,
        HTMLButtonElement,
        HTMLTextAreaElement,
        HTMLInputElement,
        HTMLFormElement,
        HTMLTemplateElement,
        HTMLAnchorElement,
        HTMLScriptElement,
        HTMLSelectElement,
        HTMLUnknownElement,
        SVGElement,
        SVGSVGElement: class extends SVGElement {},
    });

    function createElement(localName, namespace = HTML_NAMESPACE) {
        if (namespace !== HTML_NAMESPACE)
            return new SVGElement(localName, namespace);
        const lower = localName.toLowerCase();
        const constructor = htmlElementClasses[lower];
        if (constructor) {
            const element = new constructor();
            element._localName = lower;
            return element;
        }
        return new HTMLElement(lower);
    }

    function runScriptElement(script) {
        if (!script.isConnected || script._started)
            return;
        script._started = true;
        const source = script.textContent;
        if (source && script.type !== "module" && !script.hasAttribute("src"))
            (0, eval)(source);
    }

    // ------------------------------------------------------------------
    // HTML parsing and serialization
    //
    // Enough HTML for Octane's templates, which its compiler minifies:
    // unquoted attribute values, omitted end tags, and "<!>" comments as
    // markers.

    const VOID_ELEMENTS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
    const RAW_TEXT_ELEMENTS = new Set(["script", "style", "textarea", "title"]);
    const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

    function decodeEntities(text) {
        if (text.indexOf("&") === -1)
            return text;
        return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name) => {
            if (name[0] === "#")
                return String.fromCodePoint(name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10));
            return ENTITIES[name.toLowerCase()] ?? match;
        });
    }

    const attributePattern = /\s*([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/y;

    function parseHTML(html, root) {
        const stack = [root];
        const current = () => stack[stack.length - 1];
        const isSvg = () => {
            const top = current();
            return top.nodeType === ELEMENT_NODE && top._namespace === SVG_NAMESPACE;
        };
        let i = 0;
        while (i < html.length) {
            const lt = html.indexOf("<", i);
            const textEnd = lt === -1 ? html.length : lt;
            if (textEnd > i)
                current()._insert(new Text(decodeEntities(html.slice(i, textEnd))), null);
            if (lt === -1)
                break;
            i = lt;
            if (html.startsWith("<!--", i)) {
                const end = html.indexOf("-->", i + 4);
                current()._insert(new Comment(html.slice(i + 4, end === -1 ? html.length : end)), null);
                i = end === -1 ? html.length : end + 3;
            } else if (html[i + 1] === "!" || html[i + 1] === "?") {
                // A bogus comment, such as "<!>" or a doctype.
                const end = html.indexOf(">", i);
                const body = html.slice(i + 2, end === -1 ? html.length : end);
                if (!/^doctype/i.test(body))
                    current()._insert(new Comment(body), null);
                i = end === -1 ? html.length : end + 1;
            } else if (html[i + 1] === "/") {
                const end = html.indexOf(">", i);
                const name = html
                    .slice(i + 2, end === -1 ? html.length : end)
                    .trim()
                    .toLowerCase();
                for (let depth = stack.length - 1; depth > 0; depth--) {
                    if (stack[depth]._localName.toLowerCase() === name) {
                        stack.length = depth;
                        break;
                    }
                }
                i = end === -1 ? html.length : end + 1;
            } else if (/[A-Za-z]/.test(html[i + 1] ?? "")) {
                let j = i + 1;
                while (j < html.length && !/[\s/>]/.test(html[j]))
                    j++;
                const rawName = html.slice(i + 1, j);
                const svg = isSvg() || rawName.toLowerCase() === "svg";
                const element = createElement(svg ? rawName : rawName.toLowerCase(), svg ? SVG_NAMESPACE : HTML_NAMESPACE);
                let selfClosing = false;
                for (;;) {
                    while (j < html.length && /\s/.test(html[j]))
                        j++;
                    if (j >= html.length)
                        break;
                    if (html[j] === ">") {
                        j++;
                        break;
                    }
                    if (html[j] === "/") {
                        selfClosing = true;
                        j++;
                        continue;
                    }
                    attributePattern.lastIndex = j;
                    const match = attributePattern.exec(html);
                    if (!match) {
                        j++;
                        continue;
                    }
                    const name = svg ? match[1] : match[1].toLowerCase();
                    if (!element._attributes.has(name))
                        element._attributes.set(name, decodeEntities(match[2] ?? match[3] ?? match[4] ?? ""));
                    j = attributePattern.lastIndex;
                }
                current()._insert(element, null);
                i = j;
                const localName = element._localName;
                if (svg ? selfClosing : VOID_ELEMENTS.has(localName))
                    continue;
                if (!svg && RAW_TEXT_ELEMENTS.has(localName)) {
                    const close = html.toLowerCase().indexOf(`</${localName}`, i);
                    const end = close === -1 ? html.length : close;
                    const text = html.slice(i, end);
                    if (text)
                        element._insert(new Text(localName === "textarea" || localName === "title" ? decodeEntities(text) : text), null);
                    i = close === -1 ? html.length : html.indexOf(">", close) + 1 || html.length;
                    continue;
                }
                stack.push(element._contentRoot());
            } else {
                current()._insert(new Text("<"), null);
                i++;
            }
        }
    }

    function escapeText(text) {
        return text
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/\u00a0/g, "&nbsp;");
    }
    function escapeAttribute(text) {
        return text
            .replace(/&/g, "&amp;")
            .replace(/"/g, "&quot;")
            .replace(/\u00a0/g, "&nbsp;");
    }
    function serialize(node) {
        switch (node.nodeType) {
            case TEXT_NODE: {
                const parent = node._parent;
                return parent && parent.nodeType === ELEMENT_NODE && RAW_TEXT_ELEMENTS.has(parent._localName) && parent._localName !== "textarea" ? node._data : escapeText(node._data);
            }
            case COMMENT_NODE:
                return `<!--${node._data}-->`;
            case ELEMENT_NODE: {
                const name = node._localName;
                let html = `<${name}`;
                for (const attribute of node.getAttributeNames())
                    html += ` ${attribute}="${escapeAttribute(node._attributes.get(attribute))}"`;
                html += ">";
                if (VOID_ELEMENTS.has(name))
                    return html;
                html += node.innerHTML;
                return `${html}</${name}>`;
            }
            default: {
                let html = "";
                for (let child = node._first; child; child = child._next)
                    html += serialize(child);
                return html;
            }
        }
    }

    // ------------------------------------------------------------------
    // Selectors
    //
    // Compound selectors (type, #id, .class, [attr], [attr=value] and the
    // other attribute operators, :not(), :first-child, :last-child, :scope)
    // joined by descendant and child combinators, in comma-separated lists.
    // Compiled selectors are cached.

    const selectorCache = new Map();

    function compileSelector(selector) {
        selector = String(selector);
        let compiled = selectorCache.get(selector);
        if (!compiled) {
            compiled = splitTopLevel(selector, ",").map((part) => compileComplex(part.trim(), selector));
            compiled.match = compileMatcher(compiled);
            selectorCache.set(selector, compiled);
        }
        return compiled;
    }

    // One function per selector, so that a query calls one function per
    // element. A single compound needs no combinator matching.
    function compileMatcher(compiled) {
        if (compiled.length === 1 && compiled[0].length === 1) {
            const tests = compiled[0][0].compound;
            if (tests.length === 0)
                return () => true;
            if (tests.length === 1)
                return tests[0];
            return (element) => matchesCompound(element, tests);
        }
        return (element) => matchesSelector(element, compiled);
    }

    function splitTopLevel(text, separator) {
        const parts = [];
        let depth = 0;
        let quote = null;
        let start = 0;
        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            if (quote) {
                if (ch === quote)
                    quote = null;
            } else if (ch === '"' || ch === "'") {
                quote = ch;
            } else if (ch === "(" || ch === "[") {
                depth++;
            } else if (ch === ")" || ch === "]") {
                depth--;
            } else if (ch === separator && depth === 0) {
                parts.push(text.slice(start, i));
                start = i + 1;
            }
        }
        parts.push(text.slice(start));
        return parts;
    }

    // Returns compounds right to left: [{ compound, combinator }], where
    // combinator relates the compound to the one before it.
    function compileComplex(text, whole) {
        if (!text)
            throw new SyntaxError(`'${whole}' is not a valid selector`);
        const compounds = [];
        let i = 0;
        let combinator = null;
        while (i < text.length) {
            if (/\s/.test(text[i])) {
                i++;
                if (combinator === null && compounds.length)
                    combinator = " ";
                continue;
            }
            if (text[i] === ">" || text[i] === "+" || text[i] === "~") {
                combinator = text[i];
                i++;
                continue;
            }
            const start = i;
            let depth = 0;
            let quote = null;
            while (i < text.length) {
                const ch = text[i];
                if (quote) {
                    if (ch === quote)
                        quote = null;
                } else if (ch === '"' || ch === "'") {
                    quote = ch;
                } else if (ch === "(" || ch === "[") {
                    depth++;
                } else if (ch === ")" || ch === "]") {
                    depth--;
                } else if (depth === 0 && (/\s/.test(ch) || ch === ">" || ch === "+" || ch === "~")) {
                    break;
                }
                i++;
            }
            compounds.push({ compound: compileCompound(text.slice(start, i), whole), combinator: compounds.length ? combinator ?? " " : null });
            combinator = null;
        }
        return compounds.reverse();
    }

    function compileCompound(text, whole) {
        const tests = [];
        let i = 0;
        const readName = () => {
            const match = /^(?:\\.|[\w-]|[^\0-\x7f])+/.exec(text.slice(i));
            if (!match)
                throw new SyntaxError(`'${whole}' is not a valid selector`);
            i += match[0].length;
            return match[0].replace(/\\(.)/g, "$1");
        };
        if (text[0] === "*") {
            i = 1;
        } else if (/[A-Za-z]/.test(text[0])) {
            const name = readName().toLowerCase();
            tests.push((element) => element._localName === name);
        }
        while (i < text.length) {
            const ch = text[i];
            if (ch === ".") {
                i++;
                const name = readName();
                tests.push((element) => hasClass(element, name));
            } else if (ch === "#") {
                i++;
                const id = readName();
                tests.push((element) => element._attributes.get("id") === id);
            } else if (ch === "[") {
                const end = text.indexOf("]", i);
                const body = text.slice(i + 1, end);
                i = end + 1;
                const match = /^\s*([^\s~|^$*!=]+)\s*(?:([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))\s*(i)?)?\s*$/.exec(body);
                if (!match)
                    throw new SyntaxError(`'${whole}' is not a valid selector`);
                const name = match[1].toLowerCase();
                const operator = match[2];
                const value = match[3] ?? match[4] ?? match[5] ?? "";
                tests.push((element) => {
                    const actual = element.getAttribute(name);
                    if (actual === null)
                        return false;
                    switch (operator) {
                        case undefined:
                            return true;
                        case "=":
                            return actual === value;
                        case "~=":
                            return actual.split(/\s+/).includes(value);
                        case "|=":
                            return actual === value || actual.startsWith(`${value}-`);
                        case "^=":
                            return value !== "" && actual.startsWith(value);
                        case "$=":
                            return value !== "" && actual.endsWith(value);
                        case "*=":
                            return value !== "" && actual.includes(value);
                    }
                    return false;
                });
            } else if (ch === ":") {
                i++;
                const name = readName().toLowerCase();
                let argument = null;
                if (text[i] === "(") {
                    let depth = 0;
                    const start = i + 1;
                    for (; i < text.length; i++) {
                        if (text[i] === "(")
                            depth++;
                        else if (text[i] === ")" && --depth === 0)
                            break;
                    }
                    argument = text.slice(start, i);
                    i++;
                }
                tests.push(compilePseudo(name, argument, whole));
            } else {
                throw new SyntaxError(`'${whole}' is not a valid selector`);
            }
        }
        return tests;
    }

    let selectorScope = null;
    function compilePseudo(name, argument, whole) {
        switch (name) {
            case "not": {
                const inner = compileSelector(argument);
                return (element) => !matchesSelector(element, inner);
            }
            case "is":
            case "where": {
                const inner = compileSelector(argument);
                return (element) => matchesSelector(element, inner);
            }
            case "first-child":
                return (element) => previousElement(element._prev) === null;
            case "last-child":
                return (element) => nextElement(element._next) === null;
            case "scope":
                return (element) => element === selectorScope;
            case "checked":
                return (element) => !!element.checked;
            case "disabled":
                return (element) => isDisabledControl(element);
            case "focus":
                return (element) => element === focusedElement;
            default:
                throw new SyntaxError(`'${whole}': the shell doesn't support :${name}`);
        }
    }

    function isClassSeparator(code) {
        return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
    }
    function hasClass(element, name) {
        const value = element._attributes.get("class");
        if (value === undefined)
            return false;
        const length = name.length;
        for (let index = value.indexOf(name); index !== -1; index = value.indexOf(name, index + 1)) {
            if ((index === 0 || isClassSeparator(value.charCodeAt(index - 1))) && (index + length === value.length || isClassSeparator(value.charCodeAt(index + length))))
                return true;
        }

        return false;
    }

    function matchesCompound(element, tests) {
        for (let i = 0; i < tests.length; i++) {
            if (!tests[i](element))
                return false;
        }

        return true;
    }

    function matchesComplex(element, compounds, index) {
        const { compound, combinator } = compounds[index];
        if (!matchesCompound(element, compound))
            return false;
        if (index === compounds.length - 1)
            return true;
        if (combinator === ">") {
            const parent = element.parentElement;
            return !!parent && matchesComplex(parent, compounds, index + 1);
        }
        if (combinator === "+") {
            const previous = previousElement(element._prev);
            return !!previous && matchesComplex(previous, compounds, index + 1);
        }
        if (combinator === "~") {
            for (let previous = previousElement(element._prev); previous; previous = previousElement(previous._prev)) {
                if (matchesComplex(previous, compounds, index + 1))
                    return true;
            }

            return false;
        }
        for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
            if (matchesComplex(ancestor, compounds, index + 1))
                return true;
        }

        return false;
    }

    function matchesSelector(element, compiled) {
        if (compiled.match !== undefined && compiled.length === 1 && compiled[0].length === 1)
            return compiled.match(element);
        for (const compounds of compiled) {
            if (matchesComplex(element, compounds, 0))
                return true;
        }

        return false;
    }

    // Visits the elements below root in tree order, calling match on each.
    // Returns the first match, or with all set, pushes every match to result.
    function queryElements(root, match, all, result) {
        let node = root._first;
        while (node !== null) {
            if (node.nodeType === ELEMENT_NODE) {
                if (match(node)) {
                    if (!all)
                        return node;
                    result.push(node);
                }
                if (node._first !== null) {
                    node = node._first;
                    continue;
                }
            }
            while (node._next === null) {
                node = node._parent;
                if (node === root)
                    return null;
            }
            node = node._next;
        }
        return null;
    }

    function querySelectorIn(root, selector) {
        const match = compileSelector(selector).match;
        const previousScope = selectorScope;
        selectorScope = root;
        try {
            return queryElements(root, match, false, null);
        } finally {
            selectorScope = previousScope;
        }
    }
    function querySelectorAllIn(root, selector) {
        const match = compileSelector(selector).match;
        const previousScope = selectorScope;
        selectorScope = root;
        const result = [];
        try {
            queryElements(root, match, true, result);
        } finally {
            selectorScope = previousScope;
        }
        return result;
    }

    // ------------------------------------------------------------------
    // Focus, activation and form submission

    let focusedElement = null;

    function isDisabledControl(element) {
        const name = element._localName;
        return (name === "button" || name === "input" || name === "textarea" || name === "select") && element.hasAttribute("disabled");
    }
    function isFocusable(element) {
        const name = element._localName;
        if (isDisabledControl(element))
            return false;
        return name === "button" || name === "input" || name === "textarea" || name === "select" || (name === "a" && element.hasAttribute("href")) || element.hasAttribute("tabindex") || element.isContentEditable;
    }

    function focusElement(element) {
        if (element === focusedElement)
            return;
        if (element !== null && (!element.isConnected || !isFocusable(element)))
            return;
        const previous = focusedElement;
        if (previous) {
            focusedElement = null;
            previous.dispatchEvent(new FocusEvent("blur", { relatedTarget: element, view: g }));
            previous.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: element, view: g }));
        }
        if (element) {
            focusedElement = element;
            element.dispatchEvent(new FocusEvent("focus", { relatedTarget: previous, view: g }));
            element.dispatchEvent(new FocusEvent("focusin", { bubbles: true, relatedTarget: previous, view: g }));
        }
    }

    function activationBehavior(element, event) {
        if (element._localName === "button" && element.type === "submit") {
            const form = element.form;
            if (form)
                submitForm(form, element);
        }
    }

    function submitForm(form, submitter) {
        const event = new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter });
        // A real submission would navigate. The app always prevents it.
        form.dispatchEvent(event);
    }

    // ------------------------------------------------------------------
    // Layout
    //
    // A deterministic approximation, for the few places that read geometry:
    // the composer's ResizeObservers and the message list's scrollHeight.
    // Every element is a block 720px wide whose height is the sum of its
    // children's. A text node takes a 24px line per 80 characters, and a
    // textarea a line per 80 characters of its value, up to eight lines, as
    // its field-sizing does. Elements with the hidden attribute take no space.

    const BOX_WIDTH = 720;
    const LINE_HEIGHT = 24;
    const CHARACTERS_PER_LINE = 80;
    const VIEWPORT_HEIGHT = 800;

    function lineCount(text) {
        if (!text)
            return 0;
        let lines = 0;
        for (const line of text.split("\n"))
            lines += Math.max(1, Math.ceil(line.length / CHARACTERS_PER_LINE));
        return lines;
    }

    function contentHeight(element) {
        if (element.nodeType !== ELEMENT_NODE)
            return element.nodeType === TEXT_NODE ? lineCount(element._data.trim()) * LINE_HEIGHT : 0;
        if (element._attributes.has("hidden"))
            return 0;
        if (element._localName === "textarea")
            return Math.min(8, Math.max(1, lineCount(element.value))) * LINE_HEIGHT;
        let height = 0;
        for (let child = element._first; child; child = child._next)
            height += contentHeight(child);
        return height;
    }

    function boxOf(element) {
        const height
            = element === g.document.documentElement || element === g.document.body
                ? VIEWPORT_HEIGHT
                : element._localName === "textarea"
                    ? contentHeight(element)
                    : Math.min(contentHeight(element), element.classList.contains("messages") ? VIEWPORT_HEIGHT : Infinity);
        return new DOMRect(0, 0, BOX_WIDTH, element.isConnected ? height : 0);
    }

    class DOMRectReadOnly {
        constructor(x = 0, y = 0, width = 0, height = 0) {
            this.x = x;
            this.y = y;
            this.width = width;
            this.height = height;
        }
        get top() {
            return Math.min(this.y, this.y + this.height);
        }
        get left() {
            return Math.min(this.x, this.x + this.width);
        }
        get bottom() {
            return Math.max(this.y, this.y + this.height);
        }
        get right() {
            return Math.max(this.x, this.x + this.width);
        }
        toJSON() {
            return { x: this.x, y: this.y, width: this.width, height: this.height, top: this.top, left: this.left, bottom: this.bottom, right: this.right };
        }
    }
    class DOMRect extends DOMRectReadOnly {}
    Object.assign(g, { DOMRectReadOnly, DOMRect });

    // ------------------------------------------------------------------
    // Observers

    const activeResizeObservers = new Set();

    class ResizeObserver {
        constructor(callback) {
            this._callback = callback;
            this._targets = new Map();
        }
        observe(target) {
            if (this._targets.has(target))
                return;
            // A size no box has, so the first rendering update reports it.
            this._targets.set(target, { width: -1, height: -1 });
            activeResizeObservers.add(this);
            scheduleFrame();
        }
        unobserve(target) {
            this._targets.delete(target);
            if (!this._targets.size)
                activeResizeObservers.delete(this);
        }
        disconnect() {
            this._targets.clear();
            activeResizeObservers.delete(this);
        }
        _gather() {
            const entries = [];
            for (const [target, last] of this._targets) {
                const box = boxOf(target);
                if (box.width === last.width && box.height === last.height)
                    continue;
                last.width = box.width;
                last.height = box.height;
                const size = Object.freeze({ inlineSize: box.width, blockSize: box.height });
                entries.push({
                    target,
                    contentRect: new DOMRectReadOnly(0, 0, box.width, box.height),
                    borderBoxSize: [size],
                    contentBoxSize: [size],
                    devicePixelContentBoxSize: [size],
                });
            }
            return entries;
        }
    }
    g.ResizeObserver = ResizeObserver;

    function deliverResizeObservations() {
        // A browser repeats this while observations remain, for deeper
        // targets each time. Bound it the same way, roughly.
        for (let round = 0; round < 16; round++) {
            let delivered = false;
            for (const observer of [...activeResizeObservers]) {
                const entries = observer._gather();
                if (!entries.length)
                    continue;
                delivered = true;
                try {
                    observer._callback.call(observer, entries, observer);
                } catch (error) {
                    reportException(error);
                }
                microtaskCheckpoint();
            }
            if (!delivered)
                return;
        }
    }

    class MutationObserver {
        constructor(callback) {
            this._callback = callback;
        }
        observe() {}
        disconnect() {}
        takeRecords() {
            return [];
        }
    }
    class IntersectionObserver {
        constructor(callback, options = {}) {
            this._callback = callback;
            this.root = options.root ?? null;
            this.rootMargin = options.rootMargin ?? "0px";
            this.thresholds = [].concat(options.threshold ?? 0);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
        takeRecords() {
            return [];
        }
    }
    Object.assign(g, { MutationObserver, IntersectionObserver });

    // ------------------------------------------------------------------
    // Selection, ranges and tree walkers: the minimum Octane calls into.

    class Range {
        constructor() {
            this.startContainer = this.endContainer = g.document;
            this.startOffset = this.endOffset = 0;
        }
        get collapsed() {
            return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
        }
        setStart(node, offset) {
            this.startContainer = node;
            this.startOffset = offset;
        }
        setEnd(node, offset) {
            this.endContainer = node;
            this.endOffset = offset;
        }
        collapse(toStart = false) {
            if (toStart)
                this.setEnd(this.startContainer, this.startOffset);
            else
                this.setStart(this.endContainer, this.endOffset);
        }
        selectNodeContents(node) {
            this.setStart(node, 0);
            this.setEnd(node, node.nodeType === TEXT_NODE || node.nodeType === COMMENT_NODE ? node.length : node.childNodes.length);
        }
        getBoundingClientRect() {
            return new DOMRect();
        }
        getClientRects() {
            return [];
        }
        toString() {
            return "";
        }
    }
    class Selection {
        constructor() {
            this._range = null;
        }
        get rangeCount() {
            return this._range ? 1 : 0;
        }
        get anchorNode() {
            return this._range ? this._range.startContainer : null;
        }
        get anchorOffset() {
            return this._range ? this._range.startOffset : 0;
        }
        get focusNode() {
            return this._range ? this._range.endContainer : null;
        }
        get focusOffset() {
            return this._range ? this._range.endOffset : 0;
        }
        get isCollapsed() {
            return !this._range || this._range.collapsed;
        }
        getRangeAt() {
            return this._range;
        }
        addRange(range) {
            this._range = range;
        }
        removeAllRanges() {
            this._range = null;
        }
        collapse(node, offset = 0) {
            const range = new Range();
            range.setStart(node, offset);
            range.collapse(true);
            this._range = range;
        }
        extend(node, offset) {
            if (this._range)
                this._range.setEnd(node, offset);
        }
        toString() {
            return "";
        }
    }
    const selection = new Selection();

    const NodeFilter = { FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3, SHOW_ALL: 0xffffffff, SHOW_ELEMENT: 0x1, SHOW_TEXT: 0x4, SHOW_COMMENT: 0x80 };
    class TreeWalker {
        constructor(root, whatToShow = NodeFilter.SHOW_ALL, filter = null) {
            this.root = root;
            this.whatToShow = whatToShow;
            this.filter = filter;
            this.currentNode = root;
        }
        _accepts(node) {
            if (!(this.whatToShow & (1 << (node.nodeType - 1))))
                return false;
            if (!this.filter)
                return true;
            const result = typeof this.filter === "function" ? this.filter(node) : this.filter.acceptNode(node);
            return result === NodeFilter.FILTER_ACCEPT;
        }
        nextNode() {
            let node = this.currentNode;
            for (;;) {
                if (node._first) {
                    node = node._first;
                } else {
                    while (node && node !== this.root && !node._next)
                        node = node._parent;
                    if (!node || node === this.root)
                        return null;
                    node = node._next;
                }
                if (this._accepts(node)) {
                    this.currentNode = node;
                    return node;
                }
            }
        }
    }
    Object.assign(g, { Range, Selection, NodeFilter, TreeWalker });

    // ------------------------------------------------------------------
    // Document and window

    class Document extends Node {
        constructor() {
            super();
            this._documentElement = null;
        }
        get nodeType() {
            return DOCUMENT_NODE;
        }
        get nodeName() {
            return "#document";
        }
        get ownerDocument() {
            return null;
        }
        get defaultView() {
            return g;
        }
        get documentElement() {
            return nextElement(this._first);
        }
        get head() {
            return this.documentElement ? findFirst(this.documentElement, (element) => element._localName === "head") : null;
        }
        get body() {
            return this.documentElement ? findFirst(this.documentElement, (element) => element._localName === "body") : null;
        }
        get activeElement() {
            return focusedElement && focusedElement.isConnected ? focusedElement : this.body;
        }
        get readyState() {
            return "complete";
        }
        get visibilityState() {
            return "visible";
        }
        get hidden() {
            return false;
        }
        get compatMode() {
            return "CSS1Compat";
        }
        get characterSet() {
            return "UTF-8";
        }
        get location() {
            return g.location;
        }
        hasFocus() {
            return true;
        }
        get children() {
            return elementChildren(this);
        }
        _cloneSelf() {
            return new Document();
        }
        createElement(name) {
            return createElement(String(name));
        }
        createElementNS(namespace, name) {
            return createElement(String(name), namespace ?? HTML_NAMESPACE);
        }
        createTextNode(data) {
            return new Text(data);
        }
        createComment(data) {
            return new Comment(data);
        }
        createDocumentFragment() {
            return new DocumentFragment();
        }
        createRange() {
            return new Range();
        }
        createTreeWalker(root, whatToShow, filter) {
            return new TreeWalker(root, whatToShow, filter);
        }
        createEvent(type) {
            const constructor = g[type] && g[type].prototype instanceof Event ? g[type] : Event;
            const event = new constructor("");
            return event;
        }
        importNode(node, deep = false) {
            return node.cloneNode(deep);
        }
        adoptNode(node) {
            node.remove();
            return node;
        }
        getElementById(id) {
            id = String(id);
            return findFirst(this, (element) => element._attributes.get("id") === id);
        }
        getElementsByTagName(name) {
            return Element.prototype.getElementsByTagName.call(this, name);
        }
        getElementsByClassName(names) {
            return Element.prototype.getElementsByClassName.call(this, names);
        }
        querySelector(selector) {
            return querySelectorIn(this, selector);
        }
        querySelectorAll(selector) {
            return querySelectorAllIn(this, selector);
        }
        getSelection() {
            return selection;
        }
        execCommand() {
            return false;
        }
    }
    class HTMLDocument extends Document {}
    Object.assign(g, { Document, HTMLDocument });

    const document = new HTMLDocument();
    const html = createElement("html");
    html.setAttribute("lang", "en");
    html.appendChild(createElement("head"));
    html.appendChild(createElement("body"));
    document.appendChild(html);
    g.document = document;

    // The global object is the window.
    g.window = g;
    g.self = g;
    g.top = g;
    g.parent = g;
    g.frames = g;
    g.frameElement = null;
    g.name = "";
    g.addEventListener = EventTarget.prototype.addEventListener.bind(g);
    g.removeEventListener = EventTarget.prototype.removeEventListener.bind(g);
    g.dispatchEvent = EventTarget.prototype.dispatchEvent.bind(g);
    g.Window = class Window {};
    g.getSelection = () => selection;
    g.getComputedStyle = (element) => element.style;
    g.matchMedia = (query) => ({ matches: false, media: String(query), onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
    g.innerWidth = 1280;
    g.innerHeight = VIEWPORT_HEIGHT;
    g.outerWidth = 1280;
    g.outerHeight = VIEWPORT_HEIGHT;
    g.devicePixelRatio = 1;
    g.screenX = g.screenY = g.scrollX = g.scrollY = g.pageXOffset = g.pageYOffset = 0;
    g.scrollTo = g.scrollBy = () => {};
    g.screen = { width: 1280, height: VIEWPORT_HEIGHT, availWidth: 1280, availHeight: VIEWPORT_HEIGHT, colorDepth: 24 };

    const locationURL = "http://localhost/suites-experimental/chat-stream/dist/octane/index.html";
    g.location = {
        href: locationURL,
        origin: "http://localhost",
        protocol: "http:",
        host: "localhost",
        hostname: "localhost",
        port: "",
        pathname: "/suites-experimental/chat-stream/dist/octane/index.html",
        search: "",
        hash: "",
        assign() {},
        replace() {},
        reload() {},
        toString() {
            return locationURL;
        },
    };
    g.history = { length: 1, state: null, scrollRestoration: "auto", pushState() {}, replaceState() {}, back() {}, forward() {}, go() {} };
    g.navigator = { userAgent: "Mozilla/5.0 (JavaScript shell)", language: "en-US", languages: ["en-US"], platform: "", onLine: true, hardwareConcurrency: 1, maxTouchPoints: 0, cookieEnabled: false };

    class Storage {
        constructor() {
            this._items = new Map();
        }
        get length() {
            return this._items.size;
        }
        key(index) {
            return [...this._items.keys()][index] ?? null;
        }
        getItem(key) {
            const value = this._items.get(String(key));
            return value === undefined ? null : value;
        }
        setItem(key, value) {
            this._items.set(String(key), String(value));
        }
        removeItem(key) {
            this._items.delete(String(key));
        }
        clear() {
            this._items.clear();
        }
    }
    g.Storage = Storage;
    g.localStorage = new Storage();
    g.sessionStorage = new Storage();

    // Ends the page, as unloading its frame does: drops its queued tasks,
    // timers and animation frames, and every task queued after this, and
    // disconnects its ResizeObservers. Run it after the last step, so that
    // none of this page's deferred work runs during the next iteration of
    // shell-reload.js, which shares the event loop.
    g.__shellShutdown = function () {
        shutDown = true;
        for (const task of taskHeap)
            task.cancelled = true;
        taskHeap.length = 0;
        liveTimers.clear();
        frameCallbacks.clear();
        frameTask = null;
        activeResizeObservers.clear();
    };
})();
