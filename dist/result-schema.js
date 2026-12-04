import ts from "typescript";
import { sha256 } from "./util.js";
function compare(left, right) {
    return left < right ? -1 : left > right ? 1 : 0;
}
function propertyPath(path, key) {
    return /^[A-Za-z_$][\w$]*$/.test(key) ? path + "." + key : path + "[" + JSON.stringify(key) + "]";
}
export function buildResultSchema(checker, rootType, location) {
    const nodes = [];
    const identities = new Map();
    const root = visit(rootType, "$");
    const schema = { root, nodes };
    return { schema, digest: sha256(JSON.stringify(schema)) };
    function visit(type, at) {
        const known = identities.get(type);
        if (known !== undefined)
            return known;
        const index = nodes.length;
        identities.set(type, index);
        nodes.push({ kind: "json" });
        nodes[index] = describe(type, at);
        return index;
    }
    function unsupported(type, at) {
        throw new Error(at + ": unsupported JSON result type " + checker.typeToString(type));
    }
    function describe(type, at) {
        const flags = type.flags;
        if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))
            return { kind: "json" };
        if (flags & ts.TypeFlags.String)
            return { kind: "string" };
        if (flags & ts.TypeFlags.Number)
            return { kind: "number" };
        if (flags & ts.TypeFlags.Boolean)
            return { kind: "boolean" };
        if (flags & ts.TypeFlags.Null)
            return { kind: "null" };
        if (type.isStringLiteral() || type.isNumberLiteral())
            return { kind: "literal", value: type.value };
        if (flags & ts.TypeFlags.BooleanLiteral)
            return { kind: "literal", value: checker.typeToString(type) === "true" };
        if (type.isUnion()) {
            const members = type.types
                .filter((member) => !(member.flags & ts.TypeFlags.Undefined))
                .sort((a, b) => compare(checker.typeToString(a), checker.typeToString(b)));
            if (members.length === 1)
                return describe(members[0], at);
            return { kind: "union", variants: members.map((member) => visit(member, at)) };
        }
        if (checker.isTupleType(type)) {
            const tuple = type;
            const shape = tuple.target;
            const items = [];
            let rest;
            checker.getTypeArguments(tuple).forEach((item, index) => {
                const flag = shape.elementFlags[index] ?? ts.ElementFlags.Required;
                const itemPath = at + "[" + index + "]";
                if (flag & ts.ElementFlags.Variadic)
                    unsupported(item, itemPath);
                const schema = visit(item, itemPath);
                if (flag & ts.ElementFlags.Rest)
                    rest = { index: items.length, schema };
                else
                    items.push({ schema, optional: !!(flag & ts.ElementFlags.Optional) });
            });
            return { kind: "tuple", items, ...(rest ? { rest } : {}) };
        }
        if (checker.isArrayType(type)) {
            return { kind: "array", item: visit(checker.getTypeArguments(type)[0], at + "[*]") };
        }
        const isObject = (member) => !!(member.flags & ts.TypeFlags.Object);
        const symbol = type.getSymbol();
        if ((!isObject(type) && !(type.isIntersection() && type.types.every(isObject))) ||
            type.getCallSignatures().length || type.getConstructSignatures().length ||
            symbol?.getName() === "Promise" ||
            symbol?.declarations?.some((declaration) => ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration))) {
            unsupported(type, at);
        }
        const properties = [...checker.getPropertiesOfType(type)]
            .sort((a, b) => compare(a.getName(), b.getName()))
            .map((property) => {
            const key = property.getName();
            return {
                key,
                optional: !!(property.flags & ts.SymbolFlags.Optional),
                schema: visit(checker.getTypeOfSymbolAtLocation(property, location), propertyPath(at, key)),
            };
        });
        const indexes = checker.getIndexInfosOfType(type);
        if (indexes.some((index) => !(index.keyType.flags & (ts.TypeFlags.String | ts.TypeFlags.Number))))
            unsupported(type, at);
        const index = checker.getIndexTypeOfType(type, ts.IndexKind.String);
        const numericIndex = checker.getIndexTypeOfType(type, ts.IndexKind.Number);
        return {
            kind: "object",
            properties,
            ...(index ? { index: visit(index, at + "[key]") } : {}),
            ...(numericIndex ? { numericIndex: visit(numericIndex, at + "[index]") } : {}),
        };
    }
}
/** Validate decoded JSON and return the first actionable mismatch. */
export function validateResult(value, schema) {
    const problem = check(value, schema.root, "$");
    return problem && problem.path + ": " + problem.message;
    function check(item, index, path) {
        const node = schema.nodes[index];
        const expected = (description) => ({ path, message: "expected " + description });
        switch (node.kind) {
            case "json": return undefined;
            case "string": return typeof item === "string" ? undefined : expected("string");
            case "number": return typeof item === "number" && Number.isFinite(item) ? undefined : expected("number");
            case "boolean": return typeof item === "boolean" ? undefined : expected("boolean");
            case "null": return item === null ? undefined : expected("null");
            case "literal": return item === node.value ? undefined : expected(JSON.stringify(node.value));
            case "union": {
                let deeper;
                for (const variant of node.variants) {
                    const mismatch = check(item, variant, path);
                    if (!mismatch)
                        return undefined;
                    if (mismatch.path.length > path.length && (!deeper || mismatch.path.length > deeper.path.length))
                        deeper = mismatch;
                }
                return deeper ?? expected("one of the declared variants");
            }
            case "array":
            case "tuple": {
                if (!Array.isArray(item))
                    return expected("array");
                const rest = node.kind === "tuple" ? node.rest : undefined;
                const suffix = node.kind === "tuple" && rest ? node.items.length - rest.index : 0;
                if (node.kind === "tuple") {
                    const min = node.items.filter((member) => !member.optional).length;
                    if (item.length < min || (!rest && item.length > node.items.length))
                        return expected("tuple of the declared length");
                }
                for (let i = 0; i < item.length; i++) {
                    const child = node.kind === "array" ? node.item
                        : !rest || i < rest.index ? node.items[i].schema
                            : i < item.length - suffix ? rest.schema
                                : node.items[node.items.length - item.length + i].schema;
                    const mismatch = check(item[i], child, path + "[" + i + "]");
                    if (mismatch)
                        return mismatch;
                }
                return undefined;
            }
            case "object": {
                if (item === null || typeof item !== "object" || Array.isArray(item))
                    return expected("object");
                const value = item;
                const unlisted = new Set(Object.keys(value));
                for (const member of node.properties) {
                    const selected = propertyPath(path, member.key);
                    if (!unlisted.delete(member.key)) {
                        if (!member.optional)
                            return { path: selected, message: "required property is missing" };
                    }
                    else {
                        const mismatch = check(value[member.key], member.schema, selected);
                        if (mismatch)
                            return mismatch;
                    }
                }
                for (const key of unlisted) {
                    const selected = propertyPath(path, key);
                    const child = node.numericIndex !== undefined && String(Number(key)) === key ? node.numericIndex : node.index;
                    if (child === undefined)
                        return { path: selected, message: "unexpected property" };
                    const mismatch = check(value[key], child, selected);
                    if (mismatch)
                        return mismatch;
                }
                return undefined;
            }
        }
    }
}
