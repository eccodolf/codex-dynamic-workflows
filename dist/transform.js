import ts from "typescript";
import { analyzePhases } from "./graph.js";
import { shortHash } from "./util.js";
/** Fill a hole with a typed body, retaining its stable graph station and scope. */
export function spliceHoleFills(source, fills) {
    const sf = ts.createSourceFile("wf.ts", source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const sites = [];
    const visit = (node) => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "hole" && node.arguments.length < 3) {
            const name = node.arguments[0];
            if (name && ts.isStringLiteral(name) && fills[name.text] !== undefined) {
                sites.push({ start: node.getStart(sf), end: node.end, name: name.text, trailing: !!node.arguments.hasTrailingComma });
            }
        }
        node.forEachChild(visit);
    };
    sf.forEachChild(visit);
    let out = source;
    const spliced = [];
    for (const site of sites.sort((a, b) => b.start - a.start)) {
        const fill = fills[site.name].trim();
        const head = source.slice(site.start, site.end - 1);
        const replacement = `${head}${site.trailing ? "" : ", "}async () => {\n${indent(fill, 2)}\n})`;
        out = out.slice(0, site.start) + replacement + out.slice(site.end);
        spliced.push(site.name);
    }
    return { source: out, spliced };
}
function isWorldCall(node) {
    const expression = node.expression;
    return ts.isPropertyAccessExpression(expression) && expression.name.text === "run" &&
        ts.isIdentifier(expression.expression) && expression.expression.text === "world";
}
function worldReplaySites(sf) {
    const printer = ts.createPrinter({ removeComments: true });
    const groups = new Map();
    const sites = new Map();
    function visit(node) {
        if (ts.isCallExpression(node) && isWorldCall(node)) {
            const scope = [];
            for (let parent = node.parent; parent && !ts.isSourceFile(parent); parent = parent.parent) {
                if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isFunctionDeclaration(parent)) {
                    if (parent.name)
                        scope.push(printer.printNode(ts.EmitHint.Unspecified, parent.name, sf));
                }
            }
            // A new binding should not take the identity of an otherwise identical call.
            // Effective options are compared at execution, so spelling out defaults is harmless.
            const args = node.arguments.slice(0, 2).map((arg) => printer.printNode(ts.EmitHint.Expression, arg, sf));
            const group = shortHash(JSON.stringify([scope, args]), 16);
            const positions = groups.get(group) ?? [];
            positions.push(node.getStart(sf));
            groups.set(group, positions);
        }
        node.forEachChild(visit);
    }
    visit(sf);
    // shortcut: indistinguishable calls with the same count use source order, use distinct bindings when reordering them.
    for (const [group, positions] of groups) {
        positions.forEach((position, index) => sites.set(position, `${group}.${positions.length}.${index + 1}`));
    }
    return sites;
}
/** Erase types and attach private effect metadata without changing ordinary method calls. */
export function buildExecSource(source, holeBindings = {}) {
    const sf = ts.createSourceFile("wf.ts", source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const sites = analyzePhases(source).sites;
    const worldSites = worldReplaySites(sf);
    const traced = new Set();
    const captures = new Set();
    function collect(node) {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
            (node.expression.text === "phase" || node.expression.text === "hole")) {
            for (let p = node.parent; p && !traced.has(p); p = p.parent)
                traced.add(p);
        }
        else if (ts.isCallExpression(node) && sites.get(node.getStart(sf))?.phase) {
            const owner = ts.findAncestor(node, ts.isFunctionLike);
            if (owner)
                captures.add(owner);
        }
        node.forEachChild(collect);
    }
    collect(sf);
    const transformer = (context) => (root) => {
        const f = ts.factory;
        const check = f.createIdentifier("__wfCheckLoop");
        const loops = new Map();
        const arms = new Map();
        const branchOf = (node) => {
            for (let p = node.parent; p; p = p.parent) {
                const arm = arms.get(p);
                if (arm)
                    return arm;
                // A live fill is compiled independently of the enclosing switch.
                if (ts.isCallExpression(p) && ts.isIdentifier(p.expression) && p.expression.text === "hole")
                    break;
            }
            return f.createVoidZero();
        };
        let cursor = f.createUniqueName("__wfVisit");
        let trackBranches = traced.has(root);
        const call = (obj, method, ...args) => f.createCallExpression(f.createPropertyAccessExpression(obj, method), undefined, args);
        const declare = (name, init, flags = ts.NodeFlags.Const) => f.createVariableStatement(undefined, f.createVariableDeclarationList([
            f.createVariableDeclaration(name, undefined, undefined, init),
        ], flags));
        const prepend = (statement, first) => ts.isBlock(statement)
            ? f.updateBlock(statement, [first, ...statement.statements]) : f.createBlock([first, statement], true);
        const withFrame = (statements, parent) => {
            const body = [...statements];
            let start = 0;
            for (const s of body) {
                if (!ts.isExpressionStatement(s) || !ts.isStringLiteral(s.expression))
                    break;
                start++;
            }
            body.splice(start, 0, declare(cursor, call(check, "frame", ...(parent ? [parent] : []))));
            return body;
        };
        const scoped = (owner, body) => {
            const parent = cursor, prior = trackBranches;
            trackBranches = traced.has(owner);
            if (trackBranches || captures.has(owner))
                cursor = f.createUniqueName("__wfVisit");
            const result = body(parent);
            cursor = parent;
            trackBranches = prior;
            return result;
        };
        const iteration = (loop, labels) => {
            const state = traced.has(loop) ? f.createUniqueName("__wfLoop") : undefined;
            if (state)
                loops.set(loop, state);
            let statement = ts.visitEachChild(loop, (child) => {
                if (child !== loop.statement)
                    return visit(child);
                return scoped(loop, () => {
                    const guard = f.createCallExpression(check, undefined, state ? [state] : []);
                    return prepend(visit(child), state ? declare(cursor, guard) : f.createExpressionStatement(guard));
                });
            }, context);
            for (const label of labels.reverse())
                statement = f.updateLabeledStatement(label, label.label, statement);
            if (!state)
                return statement;
            const end = (reason) => f.createExpressionStatement(call(state, "end", f.createStringLiteral(reason)));
            const error = f.createUniqueName("__wfError");
            // The trailing statement is skipped on return. Catch preserves thrown values,
            // including rejections and exceptions from the loop condition.
            return f.createBlock([
                declare(state, call(cursor, "loop", f.createNumericLiteral(loop.getStart(sf)))),
                f.createTryStatement(f.createBlock([statement, end("condition")], true), f.createCatchClause(error, f.createBlock([end("error"), f.createThrowStatement(error)], true)), f.createBlock([end("return")], true)),
            ], true);
        };
        const visit = (node) => {
            if (ts.isIterationStatement(node, false))
                return iteration(node, []);
            if (ts.isLabeledStatement(node)) {
                const labels = [node];
                let body = node.statement;
                while (ts.isLabeledStatement(body)) {
                    labels.push(body);
                    body = body.statement;
                }
                if (ts.isIterationStatement(body, false))
                    return iteration(body, labels);
            }
            if (ts.isReturnStatement(node)) {
                const result = ts.visitEachChild(node, visit, context);
                let value = result.expression;
                for (let p = node.parent; p && !ts.isFunctionLike(p); p = p.parent) {
                    if (!ts.isIterationStatement(p, false))
                        continue;
                    const state = loops.get(p);
                    // Cancel an earlier jump only after evaluation. The loop's finally observes an actual return.
                    if (state)
                        value = call(state, "control", f.createVoidZero(), value ?? f.createVoidZero());
                }
                return f.updateReturnStatement(result, value);
            }
            if (ts.isBreakStatement(node) || ts.isContinueStatement(node)) {
                const jumps = [];
                for (let p = node.parent; p && !ts.isFunctionLike(p); p = p.parent) {
                    if (node.label && ts.isLabeledStatement(p) && p.label.text === node.label.text)
                        break;
                    if (!node.label && ts.isBreakStatement(node) && ts.isSwitchStatement(p))
                        break;
                    if (!ts.isIterationStatement(p, false))
                        continue;
                    const state = loops.get(p);
                    if (state)
                        jumps.push(f.createExpressionStatement(call(state, "control", f.createStringLiteral(ts.isBreakStatement(node) ? "break" : "continue"))));
                    if (!node.label)
                        break;
                }
                return jumps.length ? f.createBlock([...jumps, node], true) : node;
            }
            if (ts.isArrowFunction(node) && ts.isCallExpression(node.parent) && node.parent.arguments[2] === node &&
                ts.isIdentifier(node.parent.expression) && node.parent.expression.text === "hole" && !node.parameters.length) {
                // A live fill is compiled independently. Its cursor travels with the parked continuation.
                return scoped(node.parent, () => f.updateArrowFunction(node, node.modifiers, node.typeParameters, [f.createParameterDeclaration(undefined, undefined, cursor)], node.type, node.equalsGreaterThanToken, visit(node.body)));
            }
            if (ts.isFunctionLike(node) && "body" in node && node.body) {
                return ts.visitEachChild(node, child => {
                    if (child !== node.body)
                        return visit(child);
                    return scoped(node, parent => {
                        const body = visit(child);
                        if (cursor === parent)
                            return body;
                        const block = ts.isBlock(body) ? body : f.createBlock([f.createReturnStatement(body)], true);
                        return f.updateBlock(block, withFrame(block.statements, parent));
                    });
                }, context);
            }
            if (trackBranches && ts.isIfStatement(node)) {
                const id = "if-" + node.getStart(sf);
                arms.set(node.thenStatement, f.createStringLiteral(id + "-then"));
                if (node.elseStatement)
                    arms.set(node.elseStatement, f.createStringLiteral(id + "-else"));
                const updated = ts.visitEachChild(node, visit, context);
                const condition = call(cursor, "choose", f.createStringLiteral(id), updated.expression);
                return f.updateIfStatement(updated, condition, updated.thenStatement, updated.elseStatement);
            }
            if (trackBranches && ts.isSwitchStatement(node)) {
                const matched = f.createUniqueName("__wfMatched");
                arms.set(node.caseBlock, matched);
                const updated = ts.visitEachChild(node, visit, context);
                const clauses = updated.caseBlock.clauses.map((clause, index) => {
                    const arm = ts.isCaseClause(clause) ? "case-" + (index + 1) : "default";
                    const branch = call(cursor, "branch", f.createStringLiteral("switch-" + node.getStart(sf) + "-" + arm));
                    const statements = [f.createExpressionStatement(f.createBinaryExpression(matched, ts.SyntaxKind.BarBarEqualsToken, branch)), ...clause.statements];
                    return ts.isCaseClause(clause) ? f.updateCaseClause(clause, clause.expression, statements) : f.updateDefaultClause(clause, statements);
                });
                return f.createBlock([declare(matched, f.createFalse(), ts.NodeFlags.Let),
                    f.updateSwitchStatement(updated, updated.expression, f.updateCaseBlock(updated.caseBlock, clauses))], true);
            }
            if (ts.isCallExpression(node)) {
                const callback = node.arguments[0];
                if (traced.has(root) && ts.isIdentifier(node.expression) && node.expression.text === "future" &&
                    callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
                    // Capture the parent now. The future starts in a later microtask.
                    const capture = scoped(callback, () => f.createArrowFunction(undefined, undefined, [f.createParameterDeclaration(undefined, undefined, cursor)], undefined, undefined, ts.visitEachChild(callback, visit, context)));
                    return f.updateCallExpression(node, node.expression, undefined, [
                        f.createCallExpression(capture, undefined, [call(check, "frame", cursor)]),
                    ]);
                }
                if (ts.isIdentifier(node.expression) && node.expression.text === "phase" && node.arguments.length === 1) {
                    return f.updateCallExpression(node, node.expression, undefined, [
                        ...node.arguments, cursor, branchOf(node), f.createNumericLiteral(node.getStart(sf)),
                    ]);
                }
                const bindings = holeBindings[node.getStart(sf)];
                if (bindings || ts.isIdentifier(node.expression) && node.expression.text === "hole") {
                    const args = node.arguments.map((arg) => ts.visitNode(arg, visit));
                    if (args.length < 3)
                        args.push(f.createVoidZero());
                    return f.updateCallExpression(node, node.expression, undefined, [
                        ...args, bindings ? holeScope(bindings) : f.createVoidZero(), cursor, branchOf(node),
                    ]);
                }
                const isAsk = ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "ask" && node.arguments.length === 1
                    && (!(node.flags & ts.NodeFlags.OptionalChain) || !!node.questionDotToken || !!node.expression.questionDotToken);
                const isWorld = isWorldCall(node);
                const isReport = ts.isIdentifier(node.expression) && node.expression.text === "report";
                if (!isAsk && !isWorld && !isReport)
                    return ts.visitEachChild(node, visit, context);
                const site = sites.get(node.getStart(sf));
                const args = node.arguments.map((a) => ts.visitNode(a, visit));
                const phase = ts.factory.createStringLiteral(site?.phase ?? "");
                // A later marker with the same name cannot replace a deferred callback's lexical visit.
                const visitId = site?.phase && (site.marker !== undefined || site.nameLookup)
                    ? call(f.createPropertyAccessExpression(cursor, "visits"), "get", site.marker === undefined ? phase : f.createNumericLiteral(site.marker))
                    : f.createVoidZero();
                if (isAsk && ts.isPropertyAccessExpression(node.expression)) {
                    const t = node.typeArguments?.[0];
                    const typeName = t?.getText(sf);
                    // The realm's preparer recognizes actual agent handles at runtime. Other
                    // .ask methods receive exactly their original arguments and this value.
                    const prepare = ts.factory.createCallExpression(ts.factory.createIdentifier("__wfPrepareAsk"), undefined, [
                        ts.visitNode(node.expression.expression, visit),
                        typeName ? ts.factory.createStringLiteral(typeName) : ts.factory.createVoidZero(), phase,
                        node.expression.questionDotToken ? ts.factory.createTrue() : ts.factory.createFalse(),
                        node.questionDotToken ? ts.factory.createTrue() : ts.factory.createFalse(),
                        visitId,
                    ]);
                    return node.questionDotToken || node.expression.questionDotToken
                        ? ts.factory.createCallChain(prepare, ts.factory.createToken(ts.SyntaxKind.QuestionDotToken), undefined, args)
                        : ts.factory.createCallExpression(prepare, undefined, args);
                }
                if (isWorld) {
                    while (args.length < 3)
                        args.push(ts.factory.createVoidZero());
                    const worldSite = ts.factory.createStringLiteral(worldSites.get(node.getStart(sf)));
                    return ts.factory.updateCallExpression(node, node.expression, undefined, [...args, phase, worldSite, visitId]);
                }
                if (isReport) {
                    while (args.length < 2)
                        args.push(ts.factory.createVoidZero());
                    return ts.factory.updateCallExpression(node, node.expression, undefined, [...args, ts.factory.createStringLiteral(site?.id ?? ""), phase, visitId]);
                }
            }
            return ts.visitEachChild(node, visit, context);
        };
        const result = ts.visitEachChild(root, visit, context);
        return trackBranches ? f.updateSourceFile(result, withFrame(result.statements)) : result;
    };
    const result = ts.transform(sf, [transformer]);
    try {
        const printed = result.transformed[0];
        const code = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed }).printFile(printed);
        return ts.transpileModule(`(async () => {\n${code}\n})();`, {
            compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None, isolatedModules: true },
        }).outputText;
    }
    finally {
        result.dispose();
    }
}
function holeScope(bindings) {
    const members = [];
    for (const binding of bindings) {
        const name = ts.factory.createStringLiteral(binding);
        const identifier = ts.factory.createIdentifier(binding);
        const value = ts.factory.createIdentifier(binding === "__wfHoleValue" ? "__wfHoleAssigned" : "__wfHoleValue");
        members.push(ts.factory.createGetAccessorDeclaration(undefined, name, [], undefined, ts.factory.createBlock([ts.factory.createReturnStatement(identifier)])));
        members.push(ts.factory.createSetAccessorDeclaration(undefined, name, [
            ts.factory.createParameterDeclaration(undefined, undefined, value),
        ], ts.factory.createBlock([ts.factory.createExpressionStatement(ts.factory.createAssignment(identifier, value))])));
    }
    return ts.factory.createObjectLiteralExpression(members);
}
/** Extract the emitted body so live and replayed fills use the same effect metadata. */
export function buildLiveHoleBody(before, after, name, holeBindings) {
    const parse = (source) => ts.createSourceFile("wf.ts", source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const revisedWorldSites = new Set(worldReplaySites(parse(after)).values());
    if ([...worldReplaySites(parse(before)).values()].some((site) => !revisedWorldSites.has(site)))
        return undefined;
    const js = ts.createSourceFile("wf.js", buildExecSource(after, holeBindings), ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    // Transpiler helpers declared outside the main wrapper belong to the full execution.
    if (js.statements.length !== 1)
        return undefined;
    let fill;
    function find(node) {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "hole") {
            const [label, , body] = node.arguments;
            if (label && ts.isStringLiteral(label) && label.text === name && body && ts.isArrowFunction(body))
                fill = body;
        }
        node.forEachChild(find);
    }
    function needsLexicalContext(node) {
        return node.kind === ts.SyntaxKind.ThisKeyword || node.kind === ts.SyntaxKind.SuperKeyword ||
            ts.isMetaProperty(node) || ts.isPrivateIdentifier(node) ||
            (ts.isIdentifier(node) && node.text === "arguments") || !!node.forEachChild((child) => needsLexicalContext(child) ? true : undefined);
    }
    find(js);
    if (!fill || needsLexicalContext(fill))
        return undefined;
    return `"use strict"; return (${preserveLexicalReceivers(fill, js)})(arguments[0]);`;
}
function preserveLexicalReceivers(fill, source) {
    const offset = fill.getStart(source);
    const references = [];
    function visit(node) {
        const callee = ts.isCallExpression(node) ? node.expression : ts.isTaggedTemplateExpression(node) ? node.tag : undefined;
        if (callee) {
            let target = callee;
            while (ts.isParenthesizedExpression(target))
                target = target.expression;
            if (ts.isIdentifier(target))
                references.push({ start: callee.getStart(source) - offset, end: callee.end - offset });
        }
        node.forEachChild(visit);
    }
    visit(fill);
    let body = fill.getText(source);
    // A context extension supplies an object receiver to a bare call or tag.
    // Read the function value first to preserve the original lexical receiver.
    for (const { start, end } of references.sort((a, b) => b.start - a.start)) {
        body = body.slice(0, start) + "(0, " + body.slice(start, end) + ")" + body.slice(end);
    }
    return body;
}
function indent(text, spaces) {
    const pad = " ".repeat(spaces);
    return text.split("\n").map((line) => line.length ? pad + line : line).join("\n");
}
