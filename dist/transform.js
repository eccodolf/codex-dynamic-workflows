import ts from "typescript";
import { analyzePhases } from "./graph.js";
/**
 * Splice fill bodies into unfilled hole() call sites.
 * `await hole<T>("name", prompt)` becomes `await (async () => { <fill> })()`.
 * Only holes without a body argument are spliced; a hole that already has one is not filled again.
 * Returns the new source and the names actually spliced.
 */
export function spliceHoleFills(source, fills) {
    const sf = ts.createSourceFile("wf.ts", source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const sites = [];
    const visit = (node) => {
        if (ts.isCallExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === "hole" &&
            node.arguments.length < 3) {
            const nameArg = node.arguments[0];
            if (nameArg && ts.isStringLiteral(nameArg) && fills[nameArg.text] !== undefined) {
                sites.push({ start: node.getStart(sf), end: node.end, name: nameArg.text });
            }
        }
        node.forEachChild(visit);
    };
    sf.forEachChild(visit);
    let out = source;
    const spliced = [];
    // apply from the end so earlier offsets stay valid
    for (const site of sites.sort((a, b) => b.start - a.start)) {
        const fill = fills[site.name].trim();
        const replacement = `(async () => {\n${indent(fill, 2)}\n})()`;
        out = out.slice(0, site.start) + replacement + out.slice(site.end);
        spliced.push(site.name);
    }
    return { source: out, spliced };
}
/**
 * Turn the effective script into executable JavaScript:
 * 1. rewrite `x.ask<T>(p)` into `x.ask(p, "T")` so the runtime facade knows the type name;
 * 2. wrap the whole script in an async IIFE so top-level await/return work;
 * 3. strip types with the TypeScript transpiler.
 */
export function buildExecSource(effectiveSource) {
    const sf = ts.createSourceFile("wf.ts", effectiveSource, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const sites = analyzePhases(effectiveSource).sites;
    const transformer = (context) => (root) => {
        const visit = (node) => {
            if (ts.isCallExpression(node)) {
                const site = sites.get(node.getStart(sf));
                const args = node.arguments.map((a) => ts.visitNode(a, visit));
                const phase = ts.factory.createStringLiteral(site?.phase ?? "");
                if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "ask" && args.length === 1) {
                    const t = node.typeArguments?.[0];
                    const typeName = t ? (ts.isTypeReferenceNode(t) ? t.typeName.getText(sf) : t.getText(sf)) : undefined;
                    return ts.factory.updateCallExpression(node, node.expression, undefined, [args[0], typeName ? ts.factory.createStringLiteral(typeName) : ts.factory.createVoidZero(), phase]);
                }
                if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "world" && node.expression.name.text === "run") {
                    while (args.length < 3)
                        args.push(ts.factory.createVoidZero());
                    return ts.factory.updateCallExpression(node, node.expression, undefined, [...args, phase]);
                }
                if (ts.isIdentifier(node.expression) && node.expression.text === "report") {
                    while (args.length < 2)
                        args.push(ts.factory.createVoidZero());
                    return ts.factory.updateCallExpression(node, node.expression, undefined, [...args, ts.factory.createStringLiteral(site?.id ?? ""), phase]);
                }
            }
            return ts.visitEachChild(node, visit, context);
        };
        return ts.visitEachChild(root, visit, context);
    };
    const printed = ts.transform(sf, [transformer]).transformed[0];
    const code = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed }).printFile(printed);
    const wrapped = `(async () => {\n${code}\n})();`;
    const transpiled = ts.transpileModule(wrapped, {
        compilerOptions: {
            target: ts.ScriptTarget.ES2020,
            module: ts.ModuleKind.None,
            isolatedModules: true,
        },
    });
    return transpiled.outputText;
}
function indent(text, spaces) {
    const pad = " ".repeat(spaces);
    return text
        .split("\n")
        .map((line) => (line.length === 0 ? line : pad + line))
        .join("\n");
}
