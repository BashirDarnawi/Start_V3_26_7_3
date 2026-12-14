"""Smart Systems boundary guard (owner decision D36, docs/SMART_SYSTEMS.md).

A system package under server/systems/<name>/ may use its own record types (OWNED_TYPES) and the
platform doors (PLATFORM_DOORS). It must never import main.py (it gets helpers through its router's
ctx), another system's package or a module that is not a platform door, and it must never name
another system's record type: not as a value (call argument, including ctx["get_entity"](...)
calls, SQL bound parameter, assignment, comparison, collection element) and not inside SQL text.
Its SQL may read and write only the ``entities`` table: users, sessions, audit_logs and every
other platform table are reached through a platform door (e.g. user_directory, ctx["audit"]).
Nor may its SQL reach a platform record type (PLATFORM_TYPES, e.g. walletPaymentRequests): neither
named in the SQL text nor bound as a value, as a literal or through a door's constant
(wallet_payments.WALLET_PAYMENT_COLLECTION). Those rows are read by a door FUNCTION
(wallet_payments.payment_request_belongs_to, wallet_ledger_rows, ...); the constant may still be
compared with or handed to a ctx helper.
"""

import ast
import importlib
import re
from pathlib import Path
from typing import Any

SERVER = Path(__file__).resolve().parent
SYSTEMS = SERVER / "systems"

# Record types of systems that still live outside server/systems/ (they move in later tasks).
NOT_YET_MOVED = {
    "manager": {
        "ads", "receipts", "customers", "pages", "exchangeRateHistory", "dollarPurchases", "financialClosures",
        "receiptTransferMutations", "receiptSettlementMutations", "adFundingMutations", "adStopMutations",
        "customerMergeMutations", "receiptCompanyCoverages", "receiptCompanyCoverageMutations",
    },
    "clothes": {"clothesProducts", "clothesShipments", "clothesOrders", "clothesSettings", "clothesOrderMutations", "clothesShipmentMutations"},
}
# Shared record types behind platform doors (wallet, subscriptions, settings, users, Meta state).
PLATFORM_TYPES = {
    "walletTransactions", "walletPaymentRequests", "serviceSubscriptions", "appSettings", "users",
    "metaImportState", "metaProviderState", "metaPartnerState", "metaFundsState", "metaHealthState",
    "officeAlerts", "officeAlertState",  # server/office_alerts.py (router-only)
}
# Platform modules a system may import. Adding a door is a reviewed, one-line change here.
PLATFORM_DOORS = {
    "db", "schemas", "wallet_payments", "payment_methods", "subscription_plans", "operations", "meta_ads",
    "startup_support", "rate_limiter", "auth_limits", "security", "rbac", "entity_projection", "http_security",
    "user_directory", "meta_collisions", "meta_token_health",
}
# Dictionary access by key is not a use of a record type ("pages" as a JSON key, row.get("ads")).
KEY_ACCESS = {"get", "pop", "setdefault"}
# SQL text: a string inside one of these calls, or any string holding an upper-case SQL keyword
# (prose such as "must come from the site" is not SQL). Then FROM/JOIN/UPDATE/INTO <table>, in
# any case, must name "entities"; "FOR UPDATE SKIP ...", "DO UPDATE SET" and functions such as
# "JOIN LATERAL jsonb_to_record(...)" are not tables. An f-string part {...} becomes DYNAMIC_TABLE.
# A string assigned to a name that a SQL call uses, or to a name ending in SQL/QUERY, is SQL too.
# Every table of a comma join counts; EXTRACT(x FROM col), IS DISTINCT FROM and CTE names are not tables.
SQL_CALLS = {"text", "execute", "exec_driver_sql"}
SQL_KEYWORD = re.compile(r"\b(?:SELECT|INSERT|UPDATE|DELETE|FROM|JOIN|INTO|TRUNCATE)\b")
SQL_TABLE = re.compile(
    r"\b(?:from|join|update|into|using|truncate(?:\s+table)?)\s+(?:(?:lateral|only)\s+)?\"?([A-Za-z_][\w.]*)(?![\w.])\"?(?!\s*\()",
    re.IGNORECASE,
)
NOT_TABLES = {"set", "skip", "nowait", "of", "select", "values", "lateral", "only", "table"}
SQL_NAME = re.compile(r"(?:^|_)(?:SQL|QUERY)$", re.IGNORECASE)
SQL_NOISE = (
    (re.compile(r"\b(extract|substring|trim|overlay|position)\s*\([^()]*\)", re.IGNORECASE), r"\1()"),
    (re.compile(r"\bis\s+(?:not\s+)?distinct\s+from\b", re.IGNORECASE), "is_distinct"),
)
CTE_NAME = re.compile(r"(?:\bwith\s+(?:recursive\s+)?|,\s*)([A-Za-z_]\w*)\s+as\s+(?:(?:not\s+)?materialized\s+)?\(", re.IGNORECASE)
FROM_LIST = re.compile(
    r"\bfrom\s+(.*?)(?=\b(?:where|group|order|limit|having|union|join|left|right|inner|outer|cross|full|natural|on|for|"
    r"offset|returning|window|using)\b|;|$)",
    re.IGNORECASE | re.DOTALL,
)
PAREN_GROUP = re.compile(r"\(([^()]*)\)")
DYNAMIC_TABLE = "__dynamic__"


def _system_folders() -> list[Path]:
    return [p for p in sorted(SYSTEMS.iterdir()) if p.is_dir() and not p.name.startswith(("_", "."))]


def _systems() -> dict[str, Path]:
    return {p.name: p for p in _system_folders()}


def _owned(name: str) -> set[str]:
    return set(importlib.import_module(f"server.systems.{name}").OWNED_TYPES)


def _foreign_types(name: str) -> set[str]:
    foreign = set().union(*NOT_YET_MOVED.values())
    for other in _systems():
        if other != name:
            foreign |= _owned(other)
    return foreign


def _resolve(module: str | None, level: int, package: str) -> str:
    if level == 0:
        return module or ""
    base = package.split(".")
    base = base[: len(base) - (level - 1)] if level > 1 else base
    return ".".join(base + ([module] if module else []))


def _callee(func: ast.AST) -> str:
    if isinstance(func, ast.Attribute):
        return func.attr
    if isinstance(func, ast.Name):
        return func.id
    if isinstance(func, ast.Subscript) and isinstance(func.slice, ast.Constant) and isinstance(func.slice.value, str):
        return func.slice.value  # ctx["get_entity"](...)
    return ""


def _docstrings(tree: ast.AST) -> set[int]:
    found: set[int] = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and node.body:
            first = node.body[0]
            if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str):
                found.add(id(first.value))
    return found


def _sql_tables(sql: str) -> list[str]:
    """Lower-case names of the tables a SQL text reads or writes (CTE names left out)."""
    for pattern, replacement in SQL_NOISE:
        sql = pattern.sub(replacement, sql)
    ctes = {m.group(1).lower() for m in CTE_NAME.finditer(sql)}
    found = [m.group(1) for m in SQL_TABLE.finditer(sql)]
    # The 2nd, 3rd... table of "FROM a, b" at every nesting level; "§" marks a (...) group.
    segments, flat = [], sql
    while (group := PAREN_GROUP.search(flat)):
        segments.append(group.group(1))
        flat = flat[: group.start()] + "§" + flat[group.end():]
    for segment in [*segments, flat]:
        for match in FROM_LIST.finditer(segment):
            for item in match.group(1).split(",")[1:]:
                word = re.match(r"\s*(?:lateral\s+)?\"?([A-Za-z_][\w.]*)\"?(\s*§)?", item, re.IGNORECASE)
                if word and not word.group(2):  # a function or subquery is not a table
                    found.append(word.group(1))
    names = [name.split(".")[-1].lower() for name in found]
    return [name for name in names if name not in ctes and name not in NOT_TABLES]


def _sql_table_problems(tree: ast.AST, docstrings: set[int]) -> list[str]:
    in_sql_call: set[int] = set()
    fstring_parts: set[int] = set()
    sql_names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and _callee(node.func) in SQL_CALLS:
            for arg in [*node.args, *(k.value for k in node.keywords)]:
                in_sql_call.update(id(n) for n in ast.walk(arg))
                sql_names.update(n.id for n in ast.walk(arg) if isinstance(n, ast.Name))
        elif isinstance(node, ast.JoinedStr):
            fstring_parts.update(id(v) for v in node.values)
    for node in ast.walk(tree):
        if isinstance(node, (ast.Assign, ast.AnnAssign)) and node.value is not None:
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            if any(isinstance(t, ast.Name) and (t.id in sql_names or SQL_NAME.search(t.id)) for t in targets):
                in_sql_call.update(id(n) for n in ast.walk(node.value))
    not_sql = docstrings | fstring_parts  # an f-string is read whole, below
    problems = []
    for node in ast.walk(tree):
        if isinstance(node, ast.JoinedStr):
            sql = "".join(v.value if isinstance(v, ast.Constant) else DYNAMIC_TABLE for v in node.values)
        elif isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in not_sql:
            sql = node.value
        else:
            continue
        if id(node) not in in_sql_call and not SQL_KEYWORD.search(sql):
            continue
        for table in _sql_tables(sql):
            if table == DYNAMIC_TABLE:
                problems.append(f"line {node.lineno}: SQL on a table named at run time (only 'entities' is allowed)")
            elif table != "entities" and table not in NOT_TABLES:
                problems.append(f"line {node.lineno}: SQL on the {table!r} table (only 'entities'; use a platform door)")
    return problems


def _door_constant_value(module: str, name: str) -> Any:
    """The value of a name imported from a platform door (None when it is not a plain constant)."""
    try:
        value = getattr(importlib.import_module(module), name, None)
    except Exception:
        return None
    return value if isinstance(value, str) else None


def _platform_type_problems(tree: ast.AST, package: str, docstrings: set[int]) -> list[str]:
    """SQL text or a SQL bound value naming a platform record type (PLATFORM_TYPES), as a literal or
    through a door's constant: those rows are read by a door function, never by the system's SQL."""
    platform_names: dict[str, str] = {}  # a local name -> the platform type it holds
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            base = _resolve(node.module, node.level, package)
            parts = base.split(".")
            if len(parts) == 2 and parts[0] == "server" and parts[1] in PLATFORM_DOORS:
                for alias in node.names:
                    value = _door_constant_value(base, alias.name)
                    if value in PLATFORM_TYPES:
                        platform_names[alias.asname or alias.name] = value
    for node in ast.walk(tree):  # one hop of aliasing: WALLET = WALLET_PAYMENT_COLLECTION
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.Name) and node.value.id in platform_names:
            platform_names.update({t.id: platform_names[node.value.id] for t in node.targets if isinstance(t, ast.Name)})
    dict_keys = {id(k) for node in ast.walk(tree) if isinstance(node, ast.Dict) for k in node.keys if k is not None}
    problems = []
    for node in ast.walk(tree):
        if not (isinstance(node, ast.Call) and _callee(node.func) in SQL_CALLS):
            continue
        for arg in [*node.args, *(k.value for k in node.keywords)]:
            for inner in ast.walk(arg):
                if isinstance(inner, ast.Name) and inner.id in platform_names:
                    problems.append(f"line {inner.lineno}: SQL binds the platform record type {platform_names[inner.id]!r} "
                                    "through a door's constant (read those rows with a door function)")
                elif isinstance(inner, ast.Constant) and isinstance(inner.value, str) and id(inner) not in dict_keys:
                    if inner.value in PLATFORM_TYPES:
                        problems.append(f"line {inner.lineno}: SQL binds the platform record type {inner.value!r} "
                                        "(read those rows with a door function)")
                    elif any(f"'{t}'" in inner.value or f'"{t}"' in inner.value for t in PLATFORM_TYPES):
                        problems.append(f"line {inner.lineno}: SQL names a platform record type (read those rows with a door function)")
    for node in ast.walk(tree):  # SQL kept in a string first (a name ending in SQL/QUERY, or holding a SQL keyword)
        if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in docstrings and SQL_KEYWORD.search(node.value):
            if any(f"'{t}'" in node.value or f'"{t}"' in node.value for t in PLATFORM_TYPES):
                problems.append(f"line {node.lineno}: SQL names a platform record type (read those rows with a door function)")
    return problems


def boundary_violations(source: str, package: str, system: str, foreign: set[str], other_systems: set[str]) -> list[str]:
    """Pure checker (also used by the self-test below)."""
    problems: list[str] = []
    tree = ast.parse(source)
    skip = _docstrings(tree)
    problems.extend(_sql_table_problems(tree, set(skip)))
    problems.extend(_platform_type_problems(tree, package, set(skip)))
    for node in ast.walk(tree):
        if isinstance(node, ast.Dict):
            skip.update(id(k) for k in node.keys if isinstance(k, ast.Constant))
        elif isinstance(node, ast.Subscript) and isinstance(node.slice, ast.Constant):
            skip.add(id(node.slice))
        elif isinstance(node, ast.Call) and _callee(node.func) in KEY_ACCESS and node.args and isinstance(node.args[0], ast.Constant):
            skip.add(id(node.args[0]))

    for node in ast.walk(tree):
        targets: list[str] = []
        if isinstance(node, ast.Import):
            targets = [alias.name for alias in node.names]
        elif isinstance(node, ast.ImportFrom):
            base = _resolve(node.module, node.level, package)
            targets = [base] + [f"{base}.{alias.name}" for alias in node.names]
        for target in targets:
            parts = target.split(".")
            if parts[0] != "server" or len(parts) < 2:
                continue  # stdlib / third-party, or the bare "server" package in "from ... import x"
            if parts[1] == "main":
                problems.append(f"line {node.lineno}: imports main.py (use the router ctx instead)")
            elif parts[1] == "systems":
                if len(parts) >= 3 and parts[2] != system and parts[2] in other_systems | {parts[2]}:
                    problems.append(f"line {node.lineno}: imports another system ({parts[2]})")
            elif parts[1] not in PLATFORM_DOORS:
                problems.append(f"line {node.lineno}: imports server.{parts[1]}, which is not a platform door")
        if isinstance(node, ast.Call) and _callee(node.func) in {"import_module", "__import__"}:
            problems.append(f"line {node.lineno}: dynamic import (not allowed in a system package)")
        if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in skip:
            text = node.value
            if text in foreign:
                problems.append(f"line {node.lineno}: uses another system's record type {text!r}")
            elif ("entities" in text or "type=" in text.replace(" ", "")) and any(f"'{t}'" in text or f'"{t}"' in text for t in foreign):
                problems.append(f"line {node.lineno}: SQL names another system's record type")
    return list(dict.fromkeys(problems))  # each problem once


def test_every_system_folder_is_a_declared_package():
    folders = _system_folders()
    assert any(p.name == "ads_studio" for p in folders)
    for folder in folders:
        init = folder / "__init__.py"
        assert init.exists(), f"{folder.name}: a system folder needs __init__.py with OWNED_TYPES"
        owned = _owned(folder.name)
        assert owned and not (owned & PLATFORM_TYPES), folder.name
        for other in _systems():
            if other != folder.name:
                assert not (owned & _owned(other)), f"{folder.name} and {other} claim the same record type"


def test_systems_stay_inside_their_boundaries():
    systems = _systems()
    failures = []
    for name, folder in systems.items():
        foreign = _foreign_types(name)
        others = set(systems) - {name}
        for path in sorted(folder.rglob("*.py")):
            rel = path.relative_to(SERVER.parent).with_suffix("")
            package = ".".join(rel.parts[:-1])
            for problem in boundary_violations(path.read_text(encoding="utf-8"), package, name, foreign, others):
                failures.append(f"{path.relative_to(SERVER)}: {problem}")
    assert not failures, "\n".join(failures)


def test_every_record_type_name_is_classified():
    """A new record type must be given an owner (a system's OWNED_TYPES, the platform, or a not-yet-moved system)."""
    classified = PLATFORM_TYPES | set().union(*NOT_YET_MOVED.values())
    for name in _systems():
        classified |= _owned(name)
    unknown = []
    for path in sorted(SERVER.rglob("*.py")):
        if path.name.startswith("test_") or "__pycache__" in path.parts:
            continue
        for node in ast.parse(path.read_text(encoding="utf-8")).body:
            if not isinstance(node, ast.Assign):
                continue
            names = [t.id for t in node.targets if isinstance(t, ast.Name)]
            values = []
            if any(re.search(r"(_COLLECTION|_TYPE)$", n) for n in names) and isinstance(node.value, ast.Constant):
                values = [node.value.value]
            elif any(re.search(r"COLLECTIONS$", n) for n in names):  # (*_TYPES sets hold kinds such as budget types)
                container = node.value.args[0] if isinstance(node.value, ast.Call) and node.value.args else node.value
                if isinstance(container, (ast.Tuple, ast.List, ast.Set)):
                    values = [e.value for e in container.elts if isinstance(e, ast.Constant)]
            for value in values:
                if isinstance(value, str) and re.fullmatch(r"[a-z][A-Za-z]{2,}", value) and value not in classified:
                    unknown.append(f"{path.relative_to(SERVER)}: {names[0]} = {value!r}")
    assert not unknown, "unclassified record types:\n" + "\n".join(unknown)


def test_the_guard_catches_violations():
    bad = (
        "from ... import main\n"
        "from ...systems.clothes import rules\n"
        "from ... import full_backup\n"
        "ORDERS_COLLECTION = 'clothesOrders'\n"
        "SQL = \"SELECT * FROM entities WHERE type='receipts'\"\n"
        "get_entity('ads', 'x')\n"
        "ctx['get_entity']('customers', 'x')\n"
        "conn.execute(text('SELECT 1 FROM entities WHERE type=:t'), {'t': 'pages'})\n"
        "rows = [r for r in rows if r['type'] == 'dollarPurchases']\n"
        "importlib.import_module('server.main')\n"
        "sql = f\"SELECT * FROM entities WHERE type='clothesShipments' AND id='{x}'\"\n"
        "USER_SQL = 'SELECT id, role FROM users WHERE id = :id'\n"
        "conn.execute(text('select e.id from entities e join audit_logs a on a.resource_id = e.id'))\n"
        "conn.execute(text('SELECT e.id FROM entities e, users u WHERE u.id = e.created_by'))\n"
        "OWNER_SQL = 'select id from users where id = :id'\n"
        "q = 'select id, role from users'\nconn.execute(text(q))\n"
        "conn.execute(text('DELETE FROM entities USING audit_logs WHERE entities.id = audit_logs.resource_id'))\n"
        "conn.execute(text('TRUNCATE audit_logs'))\n"
        # A platform record type reached by the system's own SQL (D36: only a door function reads those rows).
        "conn.execute(text('SELECT id FROM entities WHERE type = :t'), {'t': 'walletPaymentRequests'})\n"
        "conn.execute(text(\"SELECT id FROM entities WHERE type = 'walletTransactions' AND deleted = false\"))\n"
        "from ...wallet_payments import WALLET_PAYMENT_COLLECTION\n"
        "conn.execute(text(where_sql), {'type': WALLET_PAYMENT_COLLECTION, 'uid': uid})\n"
        "PLAN_SQL = \"SELECT id FROM entities WHERE type = 'serviceSubscriptions'\"\n"
    )
    foreign = set().union(*NOT_YET_MOVED.values())
    found = boundary_violations(bad, "server.systems.ads_studio", "ads_studio", foreign, {"clothes"})
    assert len(found) == 22, "\n".join(found)
    assert any("'users' table" in p for p in found) and any("'audit_logs' table" in p for p in found)
    assert sum("platform record type" in p for p in found) == 4, "\n".join(found)
    assert any("'walletPaymentRequests' through a door's constant" in p for p in found)
    clean = (
        '"""Mentions ads and pages in prose."""\n'
        "from ...db import db_conn\nfrom ... import meta_ads\nfrom .social_studio import x\n"
        "LOG_TYPE = 'socialReplyLog'\n"
        "payload = {'pages': [], 'ads': 1}\nrow.get('pages')\nrow['ads']\n"
        # A platform type through its door: the door function reads the rows; the constant is compared with
        # or handed to a ctx helper, never bound into the system's own SQL.
        "from ...wallet_payments import WALLET_PAYMENT_COLLECTION, payment_request_belongs_to\n"
        "owned = payment_request_belongs_to(conn, uid, key)\n"
        "if row['referenceType'] != WALLET_PAYMENT_COLLECTION:\n    pass\n"
        "REDACTED_TYPES = {'adCampaignRequests', 'walletTransactions'}\n"
        "ctx['find_entity_by_idempotency'](conn, 'walletTransactions', key)\n"
        'def f():\n    """Never runs SELECT id FROM users itself."""\n'
        "conn.execute(text('SELECT id FROM entities WHERE type = :t LIMIT 1 FOR UPDATE SKIP LOCKED'))\n"
        "rows = conn.execute(text(f'SELECT {cols} FROM entities WHERE {where} OFFSET 0'))\n"
        "studio_error(403, 'CROSS_SITE', 'This change must come from the Albayan site itself')\n"
        "studio_error(400, 'PICK', 'Please select a page from the list')\n"
        "conn.execute(text('SELECT EXTRACT(EPOCH FROM created_at) FROM entities'))\n"
        "conn.execute(text('SELECT id FROM entities WHERE created_by IS DISTINCT FROM owner_id'))\n"
        "conn.execute(text('WITH picked AS (SELECT id FROM entities) SELECT id FROM picked'))\n"
        "conn.execute(text('SELECT e.id FROM entities e, jsonb_each(e.data) AS j'))\n"
        "conn.execute(text('SELECT s.a FROM (SELECT a, b FROM entities WHERE 1 = 1) AS s'))\n"
    )
    assert boundary_violations(clean, "server.systems.ads_studio", "ads_studio", foreign, {"clothes"}) == []
