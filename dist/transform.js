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
    const transformer = (context) => (root) => {
        const passes = new Map();
        const visit = (node) => {
            if (ts.isStatement(node) && node.parent && ts.isIterationStatement(node.parent, false) && node.parent.statement === node) {
                const body = visitEffect(node);
                const pass = passes.get(node.parent);
                const guard = ts.factory.createCallExpression(ts.factory.createIdentifier("__wfCheckLoop"), undefined, pass ? [ts.factory.createNumericLiteral(node.parent.getStart(sf))] : []);
                // Capture the pass lexically so parallel callbacks keep their original iteration.
                const check = pass ? ts.factory.createVariableStatement(undefined, ts.factory.createVariableDeclarationList([
                    ts.factory.createVariableDeclaration(pass, undefined, undefined, guard),
                ], ts.NodeFlags.Const)) : ts.factory.createExpressionStatement(guard);
                return ts.isBlock(body)
                    ? ts.factory.updateBlock(body, [check, ...body.statements])
                    : ts.factory.createBlock([check, body], true);
            }
            return visitEffect(node);
        };
        const visitEffect = (node) => {
            if (ts.isCallExpression(node)) {
                if (ts.isIdentifier(node.expression) && node.expression.text === "phase" && node.arguments.length === 1 && sites.has(node.getStart(sf))) {
                    const loop = ts.findAncestor(node, (ancestor) => ts.isIterationStatement(ancestor, false));
                    if (loop && ts.isIterationStatement(loop, false) && node.pos >= loop.statement.pos) {
                        const pass = passes.get(loop) ?? ts.factory.createUniqueName("__wfPass");
                        passes.set(loop, pass);
                        return ts.factory.updateCallExpression(node, node.expression, undefined, [
                            ...node.arguments, ts.factory.createNumericLiteral(loop.getStart(sf)), pass,
                        ]);
                    }
                }
                const bindings = holeBindings[node.getStart(sf)];
                if (bindings) {
                    const args = node.arguments.map((arg) => ts.visitNode(arg, visit));
                    return ts.factory.updateCallExpression(node, node.expression, undefined, [
                        ...args, ts.factory.createVoidZero(), holeScope(bindings),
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
                    ]);
                    return node.questionDotToken || node.expression.questionDotToken
                        ? ts.factory.createCallChain(prepare, ts.factory.createToken(ts.SyntaxKind.QuestionDotToken), undefined, args)
                        : ts.factory.createCallExpression(prepare, undefined, args);
                }
                if (isWorld) {
                    while (args.length < 3)
                        args.push(ts.factory.createVoidZero());
                    const worldSite = ts.factory.createStringLiteral(worldSites.get(node.getStart(sf)));
                    return ts.factory.updateCallExpression(node, node.expression, undefined, [...args, phase, worldSite]);
                }
                if (isReport) {
                    while (args.length < 2)
                        args.push(ts.factory.createVoidZero());
                    return ts.factory.updateCallExpression(node, node.expression, undefined, [...args, ts.factory.createStringLiteral(site?.id ?? ""), phase]);
                }
            }
            return ts.visitEachChild(node, visit, context);
        };
        return ts.visitEachChild(root, visit, context);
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
    return `"use strict"; return (${preserveLexicalReceivers(fill, js)})();`;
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
