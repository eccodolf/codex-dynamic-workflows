import ts from "typescript";
import { analyzePhases } from "./graph.js";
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
/** Erase types and attach private effect metadata without changing ordinary method calls. */
export function buildExecSource(source) {
    const sf = ts.createSourceFile("wf.ts", source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const sites = analyzePhases(source).sites;
    const transformer = (context) => (root) => {
        const visit = (node) => {
            if (ts.isCallExpression(node)) {
                const isAsk = ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "ask" && node.arguments.length === 1
                    && (!(node.flags & ts.NodeFlags.OptionalChain) || !!node.questionDotToken || !!node.expression.questionDotToken);
                const isWorld = ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "world" && node.expression.name.text === "run";
                const isReport = ts.isIdentifier(node.expression) && node.expression.text === "report";
                if (!isAsk && !isWorld && !isReport)
                    return ts.visitEachChild(node, visit, context);
                const site = sites.get(node.getStart(sf));
                const args = node.arguments.map((a) => ts.visitNode(a, visit));
                const phase = ts.factory.createStringLiteral(site?.phase ?? "");
                if (isAsk && ts.isPropertyAccessExpression(node.expression)) {
                    const t = node.typeArguments?.[0];
                    const typeName = t ? (ts.isTypeReferenceNode(t) ? t.typeName.getText(sf) : t.getText(sf)) : undefined;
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
                    return ts.factory.updateCallExpression(node, node.expression, undefined, [...args, phase]);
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
function indent(text, spaces) {
    const pad = " ".repeat(spaces);
    return text.split("\n").map((line) => line.length ? pad + line : line).join("\n");
}
