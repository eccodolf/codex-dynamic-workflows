import ts from "typescript";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { facadeSource } from "./facade.js";
import { analyzePhases } from "./graph.js";
import { buildResultSchema } from "./result-schema.js";
/** Identifiers with no place in a replayable run. */
const FORBIDDEN_GLOBALS = new Set([
    "Date", "fetch", "fs", "process", "globalThis", "WebSocket", "XMLHttpRequest",
    "setTimeout", "setInterval", "setImmediate", "queueMicrotask", "require",
    "Buffer", "__dirname", "__filename", "eval", "Function", "import",
    "importMeta", "console",
]);
const SNIPPET_FORBIDDEN = new Set([
    "phase", "agent", "hole", "report", "channel", "future", "artifact", "run", "args",
]);
/** Where the TypeScript lib/*.d.ts files live: bundled next to the build, or a dev checkout. */
function findTsLibDir() {
    const bundled = path.join(path.dirname(fileURLToPath(import.meta.url)), "tslib");
    if (fs.existsSync(path.join(bundled, "lib.es2023.d.ts")))
        return bundled;
    try {
        return path.join(path.dirname(fileURLToPath(import.meta.resolve("typescript/package.json"))), "lib");
    }
    catch {
        // bundled builds have no node_modules: the check above already caught the bundled case
        return bundled;
    }
}
const TS_LIB_DIR = findTsLibDir();
// Marketplace updates can remove the version directory while this server is still running.
const TS_LIBS = new Map();
for (const file of ts.sys.readDirectory(TS_LIB_DIR, [".d.ts"], undefined, ["lib.es*.d.ts", "lib.decorators*.d.ts"], 1)) {
    const text = ts.sys.readFile(file);
    if (text !== undefined)
        TS_LIBS.set(path.basename(file), text);
}
const WRAP_PREFIX = "async function __wf_main() {\n";
const WRAP_SUFFIX = "\n}\n";
/** True when the identifier is a property name or a declared name, not a value read. */
function isNamePosition(node) {
    const p = node.parent;
    if (!p)
        return false;
    if (ts.isPropertyAccessExpression(p) || ts.isPropertySignature(p) || ts.isPropertyDeclaration(p))
        return p.name === node;
    if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p))
        return p.name === node;
    if (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionDeclaration(p) || ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p))
        return p.name === node;
    if (ts.isBindingElement(p))
        return p.name === node;
    if (ts.isQualifiedName(p))
        return p.right === node;
    return false;
}
export const LINEAR_WORKFLOW = "Linear workflows are not supported. Use branching, a loop, or parallel work.";
export function hasNonlinearFlow(source) {
    const script = typeof source === "string" ? ts.createSourceFile("workflow.ts", source, ts.ScriptTarget.ES2022, true) : source;
    const visit = (node) => isNonlinear(node) ? true : node.forEachChild(visit);
    return script.forEachChild(visit) === true;
}
function isNonlinear(node) {
    if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
        const condition = ts.isIfStatement(node) ? node.expression : node.condition;
        return condition.kind !== ts.SyntaxKind.TrueKeyword && condition.kind !== ts.SyntaxKind.FalseKeyword;
    }
    if (ts.isSwitchStatement(node))
        return node.caseBlock.clauses.some(ts.isCaseClause);
    if (ts.isTryStatement(node))
        return node.catchClause !== undefined;
    if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node) ||
        ts.isWhileStatement(node) || ts.isDoStatement(node))
        return true;
    const tasks = promiseTasks(node);
    return tasks !== undefined && (!ts.isArrayLiteralExpression(tasks) || tasks.elements.some(ts.isSpreadElement) ||
        tasks.elements.filter((element) => !ts.isAwaitExpression(element)).length > 1);
}
function promiseTasks(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "Promise" &&
        ["all", "allSettled", "any", "race"].includes(node.expression.name.text))
        return node.arguments[0];
}
// Keep only the arithmetic for re-estimating waves, never the compiler's AST or checker.
var Exit;
(function (Exit) {
    Exit[Exit["None"] = 0] = "None";
    Exit[Exit["Continue"] = 1] = "Continue";
    Exit[Exit["Break"] = 2] = "Break";
    Exit[Exit["Return"] = 3] = "Return";
})(Exit || (Exit = {}));
function range(min, max) {
    return { min: Math.min(min, Number.MAX_SAFE_INTEGER), max: Number.isSafeInteger(max) ? max : null };
}
function batch(width) {
    return { width, exit: Exit.None, waves: limit => {
            const n = Math.ceil(width / limit);
            return { min: n, max: n };
        } };
}
const empty = batch(0);
const single = batch(1);
function combine(parts, alternatives = false) {
    if (!parts.length)
        return empty;
    if (parts.length === 1)
        return parts[0];
    const width = parts.reduce((n, p) => Math.max(n, p.width), 0);
    const exit = parts.reduce((n, p) => Math.max(n, p.exit), Exit.None);
    return { width, exit, waves(limit) {
            let min = alternatives ? Infinity : 0, max = 0, canExit = false;
            for (const part of parts) {
                const count = part.waves(limit);
                if (alternatives) {
                    min = Math.min(min, count.min);
                    max = Math.max(max, count.max ?? Infinity);
                }
                else {
                    if (!canExit)
                        min += count.min;
                    max += count.max ?? Infinity;
                    canExit ||= part.exit !== Exit.None;
                }
            }
            return range(min, max);
        } };
}
function repeat(body, times) {
    if (times === 0)
        return empty;
    const exit = body.exit === Exit.Return ? Exit.Return : Exit.None;
    if (times === null) {
        const width = body.width;
        return { width, exit, waves: () => ({ min: 0, max: width ? null : 0 }) };
    }
    return { width: body.width, exit, waves(limit) {
            const { min, max } = body.waves(limit);
            const least = body.exit >= Exit.Break ? 1 : times;
            return range(min * least, (max ?? Infinity) * times);
        } };
}
function integer(node) {
    if (!node)
        return NaN;
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken)
        return -integer(node.operand);
    return ts.isNumericLiteral(node) ? Number(node.text) : NaN;
}
function iterations(loop) {
    const { initializer, condition, incrementor } = loop;
    if (!initializer || !ts.isVariableDeclarationList(initializer) || !(initializer.flags & ts.NodeFlags.Let) ||
        initializer.declarations.length !== 1 || !condition || !ts.isBinaryExpression(condition) || !incrementor)
        return null;
    const decl = initializer.declarations[0];
    if (!ts.isIdentifier(decl.name))
        return null;
    const name = decl.name.text;
    const counter = (n) => ts.isIdentifier(n) && n.text === name;
    if (!counter(condition.left))
        return null;
    const k = ts.SyntaxKind;
    const op = condition.operatorToken.kind;
    const direction = op === k.LessThanToken || op === k.LessThanEqualsToken ? 1
        : op === k.GreaterThanToken || op === k.GreaterThanEqualsToken ? -1 : 0;
    let step = NaN;
    if ((ts.isPostfixUnaryExpression(incrementor) || ts.isPrefixUnaryExpression(incrementor)) && counter(incrementor.operand)) {
        if (incrementor.operator === k.PlusPlusToken)
            step = 1;
        if (incrementor.operator === k.MinusMinusToken)
            step = -1;
    }
    else if (ts.isBinaryExpression(incrementor) && counter(incrementor.left)) {
        if (incrementor.operatorToken.kind === k.PlusEqualsToken)
            step = integer(incrementor.right);
        if (incrementor.operatorToken.kind === k.MinusEqualsToken)
            step = -integer(incrementor.right);
    }
    const start = integer(decl.initializer), end = integer(condition.right);
    const inclusive = op === k.LessThanEqualsToken || op === k.GreaterThanEqualsToken;
    const distance = (end - start) * direction + Number(inclusive);
    if (![start, end, step, distance].every(Number.isSafeInteger) || step * direction <= 0)
        return null;
    const count = Math.max(0, Math.ceil(distance / Math.abs(step)));
    if (!Number.isSafeInteger(count * step) || !Number.isSafeInteger(start + count * step))
        return null;
    // An assignment target can also be destructured, parenthesized or in a nested closure.
    function targetsCounter(n) {
        if (ts.isElementAccessExpression(n) || ts.isPropertyAccessExpression(n))
            return false;
        return counter(n) || !!n.forEachChild(targetsCounter);
    }
    function writes(n) {
        if (ts.isBinaryExpression(n) && n.operatorToken.kind >= k.FirstAssignment && n.operatorToken.kind <= k.LastAssignment &&
            targetsCounter(n.left))
            return true;
        if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
            (n.operator === k.PlusPlusToken || n.operator === k.MinusMinusToken) && targetsCounter(n.operand))
            return true;
        if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && targetsCounter(n.initializer))
            return true;
        return !!n.forEachChild(writes);
    }
    return writes(loop.statement) ? null : count;
}
function analyzeAsks(root, sites) {
    function unwrap(expression) {
        while (ts.isParenthesizedExpression(expression) || ts.isAssertionExpression(expression) ||
            ts.isSatisfiesExpression(expression) || ts.isNonNullExpression(expression))
            expression = expression.expression;
        return expression;
    }
    function visit(n) {
        if (!n)
            return empty;
        if (ts.isBreakStatement(n) || ts.isContinueStatement(n)) {
            return { ...empty, exit: n.label ? Exit.Return : ts.isBreakStatement(n) ? Exit.Break : Exit.Continue };
        }
        if (ts.isReturnStatement(n) || ts.isThrowStatement(n))
            return { ...visit(n.expression), exit: Exit.Return };
        if (ts.isIfStatement(n) || ts.isConditionalExpression(n)) {
            const [test, yes, no] = ts.isIfStatement(n) ? [n.expression, n.thenStatement, n.elseStatement] : [n.condition, n.whenTrue, n.whenFalse];
            return combine([visit(test), combine([visit(yes), visit(no)], true)]);
        }
        if (ts.isBinaryExpression(n) && [
            ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
            ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
        ].includes(n.operatorToken.kind)) {
            return combine([visit(n.left), combine([empty, visit(n.right)], true)]);
        }
        if (ts.isForStatement(n)) {
            const condition = visit(n.condition);
            const body = combine([visit(n.statement), visit(n.incrementor), condition]);
            return combine([visit(n.initializer), condition, repeat(body, iterations(n))]);
        }
        if (ts.isForOfStatement(n) || ts.isForInStatement(n)) {
            const count = ts.isForOfStatement(n) && ts.isArrayLiteralExpression(n.expression) &&
                !n.expression.elements.some(ts.isSpreadElement) ? n.expression.elements.length : null;
            return combine([visit(n.expression), repeat(combine([visit(n.initializer), visit(n.statement)]), count)]);
        }
        if (ts.isWhileStatement(n) || ts.isDoStatement(n)) {
            const test = visit(n.expression);
            const iteration = combine([visit(n.statement), test]);
            return combine([ts.isWhileStatement(n) ? test : repeat(iteration, 1), repeat(iteration, null)]);
        }
        const argument = promiseTasks(n);
        const tasks = argument && unwrap(argument);
        if (tasks && ts.isArrayLiteralExpression(tasks)) {
            const elements = tasks.elements.map(unwrap);
            const branches = elements.map(visit);
            if (branches.every((part, i) => part === empty || (part === single && sites.has(elements[i])))) {
                return batch(branches.filter(part => part === single).length);
            }
            return combine(branches);
        }
        const children = [];
        n.forEachChild(child => {
            const part = visit(child);
            if (part !== empty)
                children.push(part);
        });
        if (sites.has(n))
            children.push(ts.isCallExpression(n) ? single : repeat(single, null));
        const work = combine(children);
        if (ts.isFunctionLike(n) || ts.isClassLike(n)) {
            if (!work.width)
                return empty;
            const parent = n.parent;
            const fill = ts.isCallExpression(parent) && ts.isIdentifier(parent.expression) && parent.expression.text === "hole";
            const local = { ...work, exit: Exit.None };
            return fill ? local : repeat(local, null);
        }
        if (ts.isSwitchStatement(n) || ts.isTryStatement(n) || ts.isOptionalChain(n))
            return combine([empty, work], true);
        return work;
    }
    return visit(root);
}
export function compileWorkflow(scriptPath, source, mode) {
    const diagnostics = [];
    const phases = [];
    const agentNames = [];
    const writes = [];
    const askSites = new Set();
    let work = empty;
    const commands = [];
    const holes = [];
    const typeDecls = new Map();
    const typeShapes = new Map();
    const models = new Set();
    let usesDefaultModel = false;
    const constTables = new Map();
    const typeUses = new Set();
    // ---- parse (unwrapped, so positions match the file on disk) ----
    const sf = ts.createSourceFile(scriptPath, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const typeCheckerNames = collectTypeDeclarations(sf, source, typeDecls, typeShapes);
    const visit = (node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
            diag(node, "a workflow script cannot import or export; the facade (agent, world, files, …) is ambient");
        }
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            diag(node, "dynamic import is not allowed in a workflow script");
        }
        if (ts.isIdentifier(node) && node.text === "__wfCheckLoop") {
            diag(node, "`__wfCheckLoop` is reserved for the workflow runtime");
        }
        if (ts.isIdentifier(node) && !isNamePosition(node)) {
            const name = node.text;
            if (FORBIDDEN_GLOBALS.has(name)) {
                diag(node, `\`${name}\` is not available in a workflow script: a replayable run cannot read the clock, randomness, or the filesystem directly (use files.* / world.run)`);
            }
            if (mode === "snippet" && SNIPPET_FORBIDDEN.has(name)) {
                diag(node, `\`${name}\` is not available in a snippet: snippets have files.*, git.*, world.run and log only`);
            }
        }
        if (ts.isPropertyAccessExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === "Math" &&
            ts.isIdentifier(node.name) &&
            node.name.text === "random") {
            diag(node, "Math.random() is not allowed: a replayed run must be deterministic");
        }
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
            const callee = node.expression.text;
            if (callee === "phase") {
                const arg = node.arguments[0];
                if (arg && ts.isStringLiteral(arg))
                    phases.push(arg.text);
                else
                    diag(node, "phase() takes a compile-time string literal name");
            }
            else if (callee === "agent") {
                const arg = node.arguments[0];
                if (arg && ts.isStringLiteral(arg))
                    agentNames.push(arg.text);
            }
            else if (callee === "hole") {
                const arg = node.arguments[0];
                if (arg && ts.isStringLiteral(arg))
                    holes.push({ name: arg.text, line: sf.getLineAndCharacterOfPosition(arg.getStart(sf)).line + 1 });
                else
                    diag(node, "the hole name is a phase name: a compile-time string literal, unique among holes and phase markers");
            }
            else if (callee === "model") {
                const table = node.arguments[1];
                const resolved = table && ts.isObjectLiteralExpression(table)
                    ? table
                    : table && ts.isIdentifier(table)
                        ? constTables.get(table.text)
                        : undefined;
                if (!resolved) {
                    diag(node, "model(key, table) takes an inline object literal or a const object of model ids");
                }
                else {
                    for (const prop of resolved.properties) {
                        if (ts.isPropertyAssignment(prop) && ts.isStringLiteral(prop.initializer)) {
                            models.add(prop.initializer.text);
                        }
                        else {
                            diag(prop, "a model table value is a string literal — the model id exactly as the user names it");
                        }
                    }
                }
            }
            else if (callee === "report") {
                const tag = node.arguments[1];
                if (tag && !ts.isStringLiteral(tag))
                    diag(tag, "a report tag is a compile-time string literal");
            }
            else if (callee === "require") {
                diag(node, "require is not available in a workflow script");
            }
        }
        // ask<Finding>(...) — the type argument must name a declared type
        if (ts.isCallExpression(node) &&
            node.typeArguments?.length === 1 &&
            ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.name) &&
            node.expression.name.text === "ask") {
            const t = node.typeArguments[0];
            if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName)) {
                typeUses.add(t.typeName.text);
            }
            else if (t.kind === ts.SyntaxKind.StringKeyword || t.kind === ts.SyntaxKind.NumberKeyword || t.kind === ts.SyntaxKind.BooleanKeyword || t.kind === ts.SyntaxKind.UnknownKeyword) {
                // primitives carry no contract to declare; the reply is parsed as the raw text
            }
            else {
                diag(t, "pass a named interface, type alias, or primitive to ask<T> — extract the inline type to a declaration (JSDoc on its properties is what the subagent reads)");
            }
        }
        // world.run("cmd", ...) — the command must be a literal so the user can approve the command set
        if (ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            node.expression.expression.text === "world" &&
            ts.isIdentifier(node.expression.name) &&
            node.expression.name.text === "run") {
            const cmd = node.arguments[0];
            if (cmd && ts.isStringLiteral(cmd))
                commands.push(cmd.text);
            else
                diag(node, "the world.run command must be a compile-time string literal: the user approves the script's command set; interpolate values into the args array");
        }
        // const ROUTES = { … } as const — the shape model() tables may reference
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
            let init = node.initializer;
            while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isTypeAssertionExpression(init)) {
                init = init.expression; // unwrap `as const` and friends
            }
            if (ts.isObjectLiteralExpression(init))
                constTables.set(node.name.text, init);
        }
        // agent({ model }) accepts a literal id or a model() reference — nothing else
        if (ts.isCallExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === "agent") {
            const opts = node.arguments[1];
            const modelProp = opts && ts.isObjectLiteralExpression(opts)
                ? opts.properties.find((pr) => ts.isPropertyAssignment(pr) && pr.name.getText(sf) === "model")
                : undefined;
            if (modelProp) {
                const init = modelProp.initializer;
                if (ts.isStringLiteral(init))
                    models.add(init.text);
                else if (init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "model")
                    void 0;
                else
                    diag(modelProp, 'the agent model is a string literal or model(key, table) — extract computed ids into a routing table');
            }
            else
                usesDefaultModel = true;
        }
        // artifact ids are literals — what a run can publish is fixed at submit
        if (ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            ts.isIdentifier(node.expression.expression) &&
            node.expression.expression.text === "artifact") {
            const id = node.arguments[0];
            if (id && !ts.isStringLiteral(id))
                diag(id, "an artifact id is a compile-time string literal");
        }
        node.forEachChild(visit);
    };
    sf.forEachChild(visit);
    // name uniqueness rules
    const seenAgents = new Set();
    for (const name of agentNames) {
        if (seenAgents.has(name)) {
            diagnostics.push({
                file: scriptPath, line: 0, col: 0,
                message: `duplicate subagent name "${name}": two subagents in one run may not share a name (name per item in a fan-out, e.g. agent(\`judge-${"item"}\`))`,
                category: "error",
            });
        }
        seenAgents.add(name);
    }
    const seenNames = new Set(phases);
    for (const { name } of holes) {
        if (seenNames.has(name)) {
            diagnostics.push({
                file: scriptPath, line: 0, col: 0,
                message: `the name "${name}" is used twice: hole names must be unique among the script's holes and phase markers`,
                category: "error",
            });
        }
        seenNames.add(name);
    }
    for (const used of typeUses) {
        if (!typeDecls.has(used)) {
            diagnostics.push({
                file: scriptPath, line: 0, col: 0,
                message: `ask<${used}>: type "${used}" is not declared in the script`,
                category: "error",
            });
        }
    }
    // ---- typecheck (wrapped in an async main so top-level await/return are legal) ----
    const wrapped = WRAP_PREFIX + source + WRAP_SUFFIX;
    const libPrefixed = facadeSource(mode);
    const program = makeProgram(scriptPath, wrapped, libPrefixed);
    for (const d of ts.getPreEmitDiagnostics(program)) {
        const td = d;
        let line = 1;
        let col = 1;
        if (td.file && typeof td.start === "number") {
            const lc = td.file.getLineAndCharacterOfPosition(td.start);
            line = lc.line + 1;
            col = lc.character + 1;
            // undo the wrapper's one-line shift
            line -= 1;
            if (line < 1) {
                line = 1;
            }
        }
        diagnostics.push({
            file: td.file?.fileName ?? scriptPath,
            line,
            col,
            message: ts.flattenDiagnosticMessageText(d.messageText, " "),
            category: d.category === ts.DiagnosticCategory.Error ? "error" : "warning",
        });
    }
    // ---- render every used type with its transitive references ----
    const typeText = Object.create(null);
    for (const used of typeUses) {
        typeText[used] = renderType(used, typeDecls, typeCheckerNames);
    }
    const typeShape = {};
    for (const used of typeUses) {
        const shape = typeShapes.get(used);
        if (shape)
            typeShape[used] = shape;
    }
    const holeBindings = {};
    const resultSchemas = Object.create(null);
    const canBuildContracts = !diagnostics.some((diagnostic) => diagnostic.category === "error");
    if (mode === "run") {
        const checkedSource = program.getSourceFile("/__wf_script__.ts");
        const checker = program.getTypeChecker();
        checkedSource.forEachChild(collectRuntimeMetadata);
        const main = checkedSource.statements[0];
        if (askSites.size && main && ts.isFunctionDeclaration(main) && main.body)
            work = analyzeAsks(main.body, askSites);
        function askMethod(declaration) {
            return declaration?.getSourceFile().fileName === "/__wf_facade__.d.ts" &&
                ts.isMethodSignature(declaration) && ts.isIdentifier(declaration.name) && declaration.name.text === "ask";
        }
        function askReference(node) {
            return checker.getTypeAtLocation(node).getNonNullableType().getCallSignatures().some(({ declaration }) => askMethod(declaration));
        }
        function collectRuntimeMetadata(node) {
            if (ts.isVariableDeclaration(node) && node.type && node.initializer && ts.isObjectBindingPattern(node.name) &&
                askMethod(checker.getTypeAtLocation(node.initializer).getProperty("ask")?.valueDeclaration)) {
                for (const binding of node.name.elements) {
                    const key = binding.propertyName ?? binding.name;
                    if ((ts.isIdentifier(key) || ts.isStringLiteral(key)) && key.text === "ask" && !askReference(binding.name))
                        askSites.add(binding);
                }
            }
            if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || (ts.isIdentifier(node) && !isNamePosition(node))) {
                let value = node;
                while (ts.isParenthesizedExpression(value.parent))
                    value = value.parent;
                const parent = value.parent;
                // A direct call or a type-preserving alias still resolves to the facade signature.
                if (!(ts.isCallExpression(parent) && parent.expression === value) && askReference(node) &&
                    !(ts.isVariableDeclaration(parent) && parent.initializer === value && askReference(parent.name)))
                    askSites.add(node);
            }
            if (!ts.isCallExpression(node))
                return node.forEachChild(collectRuntimeMetadata);
            const declaration = checker.getResolvedSignature(node)?.declaration;
            if (declaration?.getSourceFile().fileName !== "/__wf_facade__.d.ts")
                return node.forEachChild(collectRuntimeMetadata);
            if (ts.isIdentifier(node.expression) && node.expression.text === "hole" && node.arguments.length === 2) {
                const bindings = checker.getSymbolsInScope(node, ts.SymbolFlags.Value)
                    .filter((symbol) => symbol.getName() !== "arguments" && symbol.declarations?.some((declaration) => declaration.getSourceFile() === checkedSource && declaration.getStart(checkedSource) >= WRAP_PREFIX.length))
                    .map((symbol) => symbol.getName());
                holeBindings[node.getStart(checkedSource) - WRAP_PREFIX.length] = [...new Set(bindings)].sort();
            }
            if (ts.isFunctionDeclaration(declaration) && declaration.name?.text === "agent") {
                const [name, options] = node.arguments;
                const persona = options ?? (name && ts.isSpreadElement(name) ? name : undefined);
                let type = persona && checker.getTypeAtLocation(persona);
                if (persona && ts.isSpreadElement(persona)) {
                    const element = checker.getPropertyOfType(checker.getTypeAtLocation(persona.expression), options ? "0" : "1");
                    type = element && checker.getTypeOfSymbolAtLocation(element, persona);
                }
                if (persona && type && checker.getPropertyOfType(type, "budget")) {
                    diag(persona, "Remove `budget.webSearch` from the agent options. Codex CLI exposes no per-ask web search limit.");
                }
                const prop = type && checker.getPropertyOfType(type, "writes");
                if (prop) {
                    const decl = prop.valueDeclaration;
                    const init = decl && decl.parent === persona && ts.isPropertyAssignment(decl) && decl.initializer;
                    const elements = init && ts.isArrayLiteralExpression(init) ? [...init.elements] : undefined;
                    const paths = elements?.every(ts.isStringLiteralLike) ? elements.map(p => p.text) : null;
                    writes.push({ agent: name && ts.isStringLiteralLike(name) ? name.text : "(dynamic)", paths });
                }
            }
            if (askMethod(declaration)) {
                askSites.add(node);
                // Only direct .ask calls carry a result contract in the runtime transform.
                if (!canBuildContracts || node.typeArguments?.length !== 1 || !ts.isPropertyAccessExpression(node.expression) ||
                    node.expression.name.text !== "ask")
                    return node.forEachChild(collectRuntimeMetadata);
                const argument = node.typeArguments[0];
                const name = argument.getText(checkedSource);
                try {
                    const contract = buildResultSchema(checker, checker.getTypeFromTypeNode(argument), argument);
                    if (resultSchemas[name] && resultSchemas[name].digest !== contract.digest) {
                        diag(argument, `ask<${name}> refers to different result contracts. Give the contracts distinct type names.`);
                    }
                    else {
                        resultSchemas[name] = contract;
                        if (typeText[name] === undefined) {
                            if (ts.isTypeReferenceNode(argument)) {
                                const seen = new Set();
                                const referenced = [...new Set(matchIdentifiers(name))]
                                    .filter((id) => typeCheckerNames.has(id))
                                    .map((id) => renderType(id, typeDecls, typeCheckerNames, seen));
                                typeText[name] = [...referenced.filter(Boolean), `type WorkflowResult = ${name};`].join("\n\n");
                            }
                            else {
                                typeText[name] = name;
                            }
                        }
                    }
                }
                catch (error) {
                    diag(argument, `ask<${name}>: ${error.message}`);
                }
            }
            node.forEachChild(collectRuntimeMetadata);
        }
    }
    const phaseGraph = analyzePhases(source).graph;
    if (mode === "run")
        for (const warning of phaseGraph.warnings) {
            diagnostics.push({ file: scriptPath, line: warning.line, col: 1, category: "warning", message: warning.message });
        }
    if (mode === "run" && !diagnostics.some((d) => d.category === "error") && !hasNonlinearFlow(sf))
        diag(sf, LINEAR_WORKFLOW);
    const errors = diagnostics.filter((d) => d.category === "error");
    return {
        ok: errors.length === 0,
        diagnostics,
        phases: [...new Set(phases)],
        phaseGraph,
        agentNames: [...new Set(agentNames)],
        writes,
        askSites: askSites.size,
        askRange: work.waves(1),
        waveRange: work.waves,
        maxParallel: work.width,
        commands: [...new Set(commands)],
        holes,
        holeBindings,
        typeText,
        resultSchemas,
        typeShape,
        models: [...models].sort(),
        usesDefaultModel,
    };
    function diag(n, message) {
        const nodeSource = n.getSourceFile();
        const offset = nodeSource === sf ? 0 : WRAP_PREFIX.length;
        const lc = sf.getLineAndCharacterOfPosition(n.getStart(nodeSource) - offset);
        diagnostics.push({ file: scriptPath, line: lc.line + 1, col: lc.character + 1, message, category: "error" });
    }
}
/** Collect interface/type-alias declarations keyed by name, with leading JSDoc via getFullText. */
function collectTypeDeclarations(sf, source, out, shapes) {
    const names = new Set();
    const visit = (node) => {
        if (ts.isInterfaceDeclaration(node) && node.name.text) {
            out.set(node.name.text, source.slice(node.getStart(sf), node.end));
            names.add(node.name.text);
            const required = [];
            const optional = [];
            for (const member of node.members) {
                if (ts.isPropertySignature(member) && ts.isIdentifier(member.name)) {
                    (member.questionToken ? optional : required).push(member.name.text);
                }
            }
            shapes.set(node.name.text, { required, optional });
        }
        else if ((ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) && node.name.text) {
            out.set(node.name.text, source.slice(node.getStart(sf), node.end));
            names.add(node.name.text);
        }
        node.forEachChild(visit);
    };
    sf.forEachChild(visit);
    return names;
}
/** Render a type plus every other declared type its text mentions, one level of indentation flattened. */
function renderType(name, decls, declared, seen = new Set()) {
    if (seen.has(name))
        return "";
    seen.add(name);
    const own = decls.get(name) ?? `type ${name} = unknown;`;
    const referenced = [...new Set(matchIdentifiers(own))]
        .filter((id) => declared.has(id) && id !== name && !isJsDocOnly(own, id));
    const extra = referenced.map((ref) => renderType(ref, decls, declared, seen)).filter(Boolean);
    return [own, ...extra].join("\n\n");
}
function matchIdentifiers(text) {
    return [...text.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)].map((m) => m[0]);
}
function isJsDocOnly(_own, _id) {
    // good enough: identifiers inside comments are redeclared names in practice
    return false;
}
function makeProgram(scriptPath, wrappedSource, facade) {
    const memory = new Map([
        ["/__wf_script__.ts", wrappedSource],
        ["/__wf_facade__.d.ts", facade],
    ]);
    const options = {
        strict: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Classic,
        lib: ["lib.es2023.d.ts"],
        types: [],
        noEmit: true,
        noResolve: true,
        skipLibCheck: true,
    };
    const host = {
        getSourceFile: (fileName, languageVersionOrOptions) => {
            const text = host.readFile(fileName);
            if (text === undefined)
                return undefined;
            const version = typeof languageVersionOrOptions === "number" ? languageVersionOrOptions : ts.ScriptTarget.ES2022;
            return ts.createSourceFile(fileName, text, version, true, ts.ScriptKind.TS);
        },
        getDefaultLibFileName: () => "lib.es2023.d.ts",
        writeFile: () => undefined,
        getCurrentDirectory: () => "/",
        getCanonicalFileName: (f) => f,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => "\n",
        fileExists: (fileName) => memory.has(fileName) || TS_LIBS.has(path.basename(fileName)),
        readFile: (fileName) => memory.get(fileName) ?? TS_LIBS.get(path.basename(fileName)),
        directoryExists: () => true,
        getDirectories: () => [],
        realpath: (p) => p,
    };
    return ts.createProgram({
        options,
        rootNames: ["/__wf_script__.ts", "/__wf_facade__.d.ts"],
        host,
        // report positions against the wrapped source; caller shifts them back
    });
    void scriptPath;
}
export function formatDiagnostics(diags) {
    if (diags.length === 0)
        return "no diagnostics";
    return diags
        .map((d) => `${d.file}:${d.line}:${d.col} ${d.category === "error" ? "error" : "warning"}: ${d.message}`)
        .join("\n");
}
