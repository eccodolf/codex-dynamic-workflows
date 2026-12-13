import ts from "typescript";
import { shortHash } from "./util.js";
const union = (...sets) => new Set(sets.flatMap((s) => [...s]));
const fork = (f) => ({ ...f, frontier: new Set(f.frontier), values: new Map(f.values), returned: new Set() });
const named = (node, name) => !!node && ts.isIdentifier(node) && node.text === name;
/**
 * Conservative def-use/control-flow analysis for the workflow DSL. Futures get their
 * own flow; an awaited join connects their terminal phases, never their source order.
 * Hidden mutations and opaque helper calls produce warnings rather than guessed edges.
 * Sites also carry lexical phase stamps for runtime attribution and report identity.
 */
export function analyzePhases(source) {
    const sf = ts.createSourceFile("workflow.ts", source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const graph = { nodes: [], edges: [], warnings: [] };
    const sites = new Map();
    const edgeKeys = new Set();
    const siteCounts = new Map();
    const channels = new Map();
    const helpers = new Map();
    const visiting = new Set();
    const line = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    function warning(n, message) {
        if (!graph.warnings.some((w) => w.line === line(n) && w.message === message))
            graph.warnings.push({ line: line(n), message });
    }
    function edge(from, to, kind) {
        if (!from || !to || (from === to && kind !== "loop"))
            return;
        const key = JSON.stringify([from, to, kind]);
        if (!edgeKeys.has(key)) {
            edgeKeys.add(key);
            graph.edges.push({ from, to, kind });
        }
    }
    function stamp(n, phase, marker, nameLookup = marker === undefined) {
        const previous = sites.get(n.getStart(sf));
        if (previous) {
            if (previous.phase !== phase) {
                previous.phase = "";
                warning(n, "A helper is reached from multiple phases; its phase ownership is ambiguous and left unassigned.");
            }
            if (previous.marker !== marker)
                previous.marker = undefined;
            previous.nameLookup &&= nameLookup;
            return;
        }
        const key = `${phase}|${n.getText(sf)}`;
        const occurrence = siteCounts.get(key) ?? 0;
        siteCounts.set(key, occurrence + 1);
        sites.set(n.getStart(sf), { phase, marker, nameLookup, id: `site-${shortHash(key, 16)}-${occurrence}` });
    }
    function unwrap(n) {
        while (ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isParenthesizedExpression(n))
            n = n.expression;
        return n;
    }
    function addNode(n, kind) {
        const arg = n.arguments[0];
        if (!arg || !ts.isStringLiteral(arg))
            return "";
        if (!graph.nodes.some((v) => v.id === arg.text))
            graph.nodes.push({ id: arg.text, label: arg.text, line: line(n), kind });
        return arg.text;
    }
    function collect(n) {
        if (ts.isFunctionDeclaration(n) && n.name)
            helpers.set(n.name.text, n);
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
            const init = unwrap(n.initializer);
            if (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
                helpers.set(n.name.text, init);
            if (ts.isCallExpression(init) && named(init.expression, "channel"))
                channels.set(n.name.text, { producers: new Set(), consumers: new Set() });
        }
        if (ts.isCallExpression(n) && (named(n.expression, "phase") || named(n.expression, "hole")))
            addNode(n, named(n.expression, "phase") ? "phase" : "hole");
        n.forEachChild(collect);
    }
    collect(sf);
    // Conditions can contain calls with private prompts. Only show the callee.
    const printer = ts.createPrinter({ removeComments: true }, {
        substituteNode: (_, node) => ts.isCallExpression(node)
            ? ts.factory.updateCallExpression(node, node.expression, undefined, []) : node,
    });
    function conditionText(node) {
        const text = printer.printNode(ts.EmitHint.Expression, node, sf).replace(/\s+/g, " ");
        return text.length > 96 ? text.slice(0, 95) + "…" : text;
    }
    function target(n) {
        if (ts.isCallExpression(n)) {
            const { expression: callee, arguments: [arg] } = n;
            if (named(callee, "phase") || named(callee, "hole") || named(callee, "agent")) {
                return arg && ts.isStringLiteral(arg) ? arg.text : callee.getText(sf);
            }
            if (ts.isPropertyAccessExpression(callee))
                return target(callee.expression) ?? callee.name.text;
            if (ts.isIdentifier(callee))
                return callee.text;
        }
        if (ts.isContinueStatement(n))
            return "continue";
        if (ts.isBreakStatement(n))
            return "break";
        if (ts.isFunctionLike(n) || ts.isIfStatement(n))
            return undefined;
        return n.forEachChild(target) ?? (ts.isReturnStatement(n) ? "return" : ts.isThrowStatement(n) ? "throw" : undefined);
    }
    function hint(f, text) {
        const node = graph.nodes.find((v) => v.id === f.phase);
        if (!node)
            return;
        const hints = node.branches ??= [];
        const brief = text.length > 180 ? text.slice(0, 179) + "…" : text;
        if (hints.length < 4 && !hints.includes(brief))
            hints.push(brief);
    }
    function branch(f, condition, yes, no) {
        const a = target(yes), b = no && target(no);
        hint(f, "if (" + conditionText(condition) + ")" + (a ? " → " + a : "") + (b ? " · else → " + b : ""));
    }
    function body(n, f) {
        if (!n)
            return;
        if (ts.isSourceFile(n) || ts.isBlock(n)) {
            for (const s of n.statements)
                statement(s, f);
        }
        else if (ts.isStatement(n))
            statement(n, f);
        else
            expression(n, f);
    }
    const frame = (n) => ts.findAncestor(n.parent, p => ts.isFunctionLike(p) || ts.isIterationStatement(p, false));
    function closure(n, f, args = [], call) {
        const child = fork(f);
        // Only a direct helper in the marker's frame captures the caller's current visit by name.
        if (f.marker !== undefined)
            child.nameLookup = f.nameLookup === undefined && !!call && frame(call) === frame(n);
        for (let i = 0; i < n.parameters.length; i++)
            bind(n.parameters[i].name, args[i] ?? new Set(), child);
        if (n.body && !ts.isBlock(n.body))
            return expression(n.body, child);
        body(n.body, child);
        return union(child.frontier, child.returned);
    }
    function bind(n, sources, f) {
        if (ts.isIdentifier(n))
            f.values.set(n.text, sources);
        else
            for (const part of n.elements)
                if (ts.isBindingElement(part))
                    bind(part.name, sources, f);
    }
    function statement(n, f) {
        if (ts.isVariableStatement(n)) {
            for (const d of n.declarationList.declarations) {
                const init = d.initializer && unwrap(d.initializer);
                if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)))
                    continue;
                bind(d.name, init ? expression(init, f) : new Set(), f);
            }
        }
        else if (ts.isExpressionStatement(n))
            expression(n.expression, f);
        else if (ts.isReturnStatement(n) || ts.isThrowStatement(n)) {
            f.returned = union(f.returned, n.expression ? expression(n.expression, f) : new Set());
        }
        else if (ts.isBlock(n))
            body(n, f);
        else if (ts.isIfStatement(n)) {
            branch(f, n.expression, n.thenStatement, n.elseStatement);
            const condition = expression(n.expression, f);
            const a = fork(f), b = fork(f);
            a.frontier = union(a.frontier, condition);
            b.frontier = union(b.frontier, condition);
            body(n.thenStatement, a);
            body(n.elseStatement, b);
            f.frontier = union(a.frontier, b.frontier);
            f.returned = union(f.returned, a.returned, b.returned);
            for (const key of new Set([...a.values.keys(), ...b.values.keys()]))
                f.values.set(key, union(a.values.get(key) ?? new Set(), b.values.get(key) ?? new Set()));
        }
        else if (ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n)) {
            const loop = fork(f);
            const start = sites.size;
            if (ts.isForOfStatement(n) && ts.isIdentifier(n.expression)) {
                const ch = channels.get(n.expression.text);
                if (ch && f.phase)
                    ch.consumers.add(f.phase);
            }
            body(n.statement, loop);
            const first = [...sites.values()].slice(start).find((s) => !!s.phase)?.phase;
            if (first)
                for (const last of loop.frontier)
                    edge(last, first, "loop");
            f.frontier = union(f.frontier, loop.frontier);
            f.returned = union(f.returned, loop.returned);
        }
        else if (ts.isTryStatement(n)) {
            if (n.catchClause)
                hint(f, "try → " + (target(n.tryBlock) ?? "…") + " · catch → " + (target(n.catchClause.block) ?? "…"));
            const attempt = fork(f), caught = fork(f);
            body(n.tryBlock, attempt);
            body(n.catchClause?.block, caught);
            f.frontier = union(attempt.frontier, caught.frontier);
            f.returned = union(f.returned, attempt.returned, caught.returned);
            body(n.finallyBlock, f);
        }
        else if (!ts.isInterfaceDeclaration(n) && !ts.isTypeAliasDeclaration(n) && !ts.isFunctionDeclaration(n) && !ts.isBreakStatement(n) && !ts.isContinueStatement(n)) {
            if (ts.isSwitchStatement(n)) {
                const cases = n.caseBlock.clauses.map((clause) => {
                    const label = ts.isCaseClause(clause) ? conditionText(clause.expression) : "default";
                    const next = target(clause);
                    return next ? label + " → " + next : label;
                });
                hint(f, "switch (" + conditionText(n.expression) + ") · " + cases.join(" · "));
                const condition = expression(n.expression, f);
                for (const clause of n.caseBlock.clauses) {
                    const arm = fork(f);
                    arm.frontier = union(arm.frontier, condition);
                    for (const s of clause.statements)
                        statement(s, arm);
                    f.returned = union(f.returned, arm.returned);
                }
            }
            warning(n, "This statement's phase dependencies are not fully inferred.");
        }
    }
    function expression(n, f) {
        if (ts.isIdentifier(n)) {
            const parent = n.parent;
            if ((ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && parent.name === n)
                return new Set();
            return f.values.get(n.text) ?? new Set();
        }
        if (ts.isTypeNode(n))
            return new Set();
        if (ts.isConditionalExpression(n))
            branch(f, n.condition, n.whenTrue, n.whenFalse);
        if (ts.isAwaitExpression(n)) {
            const result = expression(n.expression, f);
            if (result.size)
                f.frontier = new Set(result);
            return result;
        }
        if (ts.isArrowFunction(n) || ts.isFunctionExpression(n))
            return closure(n, f);
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            const result = expression(n.right, f);
            if (ts.isIdentifier(n.left))
                f.values.set(n.left.text, result);
            else
                warning(n, "Indirect/container assignment hides phase data flow.");
            return result;
        }
        if (ts.isCallExpression(n)) {
            if (named(n.expression, "phase")) {
                const id = addNode(n, "phase");
                for (const from of f.frontier)
                    edge(from, id, "control");
                f.phase = id;
                f.marker = n.getStart(sf);
                f.nameLookup = undefined;
                f.frontier = new Set();
                stamp(n, id, f.marker);
                return new Set();
            }
            if (named(n.expression, "future")) {
                const callback = n.arguments[0];
                if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)))
                    return closure(callback, f);
                warning(n, "An indirect future callback hides phase dependencies.");
                return new Set();
            }
            if (named(n.expression, "hole")) {
                const id = addNode(n, "hole");
                for (const from of union(f.frontier, new Set(f.phase ? [f.phase] : [])))
                    edge(from, id, "control");
                stamp(n, id);
                const fill = n.arguments[2];
                if (fill && (ts.isArrowFunction(fill) || ts.isFunctionExpression(fill))) {
                    const child = fork(f);
                    child.phase = id;
                    child.marker = undefined;
                    child.nameLookup = undefined;
                    child.frontier = new Set([id]);
                    return closure(fill, child);
                }
                return new Set([id]);
            }
            const args = n.arguments.map((a) => expression(a, f));
            const inputs = union(...args);
            const invoked = unwrap(n.expression);
            if (ts.isArrowFunction(invoked) || ts.isFunctionExpression(invoked))
                return closure(invoked, f, args);
            if (ts.isPropertyAccessExpression(n.expression)) {
                const prop = n.expression;
                if (named(prop.expression, "Promise") && ["all", "allSettled", "any", "race"].includes(prop.name.text)) {
                    hint(f, "Promise." + prop.name.text);
                }
                if (prop.name.text === "ask" || (named(prop.expression, "world") && prop.name.text === "run")) {
                    stamp(n, f.phase, f.marker, f.nameLookup);
                    for (const from of inputs)
                        edge(from, f.phase, "data");
                    return new Set(f.phase ? [f.phase] : []);
                }
                if (ts.isIdentifier(prop.expression)) {
                    const ch = channels.get(prop.expression.text);
                    if (ch && prop.name.text === "send") {
                        if (f.phase)
                            ch.producers.add(f.phase);
                        return inputs;
                    }
                    if (["push", "unshift", "set", "add", "splice"].includes(prop.name.text))
                        warning(n, `Mutation of container "${prop.expression.text}" hides phase data flow.`);
                }
                return union(inputs, expression(prop.expression, f));
            }
            if (named(n.expression, "report"))
                stamp(n, f.phase, f.marker, f.nameLookup);
            const helper = ts.isIdentifier(n.expression) && helpers.get(n.expression.text);
            if (helper) {
                const key = n.expression.getText(sf);
                if (visiting.has(key)) {
                    warning(n, "Recursive helper dependencies are not inferred.");
                    return inputs;
                }
                visiting.add(key);
                const result = closure(helper, f, args, n);
                visiting.delete(key);
                return result;
            }
            if (ts.isIdentifier(n.expression) && !["agent", "channel", "report", "log", "model", "Number", "String", "Boolean", "Error"].includes(n.expression.text))
                warning(n, `Opaque call "${n.expression.text}" may hide phase dependencies.`);
            return inputs;
        }
        let result = new Set();
        n.forEachChild((child) => { result = union(result, expression(child, f)); });
        return result;
    }
    body(sf, { phase: "", frontier: new Set(), values: new Map(), returned: new Set() });
    for (const ch of channels.values())
        for (const from of ch.producers)
            for (const to of ch.consumers)
                edge(from, to, "stream");
    return { graph, sites };
}
