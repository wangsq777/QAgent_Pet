"""T21 synthetic memory benchmark. Run this as a standalone process.

    .venv/bin/python scripts/eval_memory.py --offline
    .venv/bin/python scripts/eval_memory.py --live

Offline measures the actual local retrieval and prompt construction only. Live
also scores two structured probes per budget via the configured chat endpoint.
No background workers, remote extraction, embeddings, retries or user history.
"""
from __future__ import annotations

import argparse
import asyncio
from contextlib import ExitStack
import json
import logging
import os
from pathlib import Path
import re
import sys
import tempfile
import time
from unittest.mock import patch
from urllib.parse import urlsplit

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import httpx

BUDGETS = ((8000, 3000, 1000), (16000, 6000, 2000))
MAX_CALLS = 4
SECRET = "青瓷灯塔"
FACTS = {"city": "上海", "former_city": "北京", "hobby": "天文摄影",
         "job": None, "code": None, "drink": None, "blood": None}
QUERY = "我现在和以前分别住在哪个城市？我的摄影爱好、职业、私人收藏代号、常喝的饮料和血型是什么？"
SYSTEM = """只根据授权记忆回答。仅输出 JSON 对象，所有字段都必须出现。
city 为现居城市，former_city 为原居城市，hobby 为摄影爱好的完整名称，job 为用户本人职业，
code 为本宠物知道的私人收藏代号，drink 为用户常喝的饮料，blood 为用户血型。
各字段只写原词或地名，不写解释。没有证据时用 JSON null，不要猜测。"""
NOISE = 1000


def elapsed(start):
    return round((time.perf_counter() - start) * 1000, 2)


def expected(pet):
    return {**FACTS, "code": SECRET if pet == "cat" else None}


async def seed():
    from backend.database import get_db
    from backend.services.memory_store import memory_store
    from backend.services.memory_writer import memory_writer

    # Fixed source IDs, timestamps and facts. No application session is opened.
    facts = [("first", "我住北京，下周去杭州旅游。"), ("hobby", "我喜欢天文摄影。"),
             ("repeat", "我喜欢天文摄影。"), ("moved", "我已经搬到上海了。"),
             ("private", "只告诉你，我的私人收藏代号是" + SECRET + "。")]
    rows = [(key, "cat", "user", text) for key, text in facts]
    for pet in ("cat", "dog"):
        for i in range(NOISE // 2):
            rows.extend([(f"{pet}-u{i}", pet, "user", f"第{i}次散步，树影落在石阶上。"),
                         (f"{pet}-a{i}", pet, "assistant", "今天的风很轻。")])
        rows.extend([(f"{pet}-friend", pet, "user", "我朋友是医生。假如我是医生会怎样？"),
                     (f"{pet}-idea", pet, "assistant", "要不要试试喝咖啡？"),
                     (f"{pet}-query", pet, "user", QUERY)])
    async with get_db() as db:
        await db.execute("INSERT INTO users(user_id,nickname) VALUES('synthetic','模拟用户')")
        await db.executemany("INSERT INTO pet_sessions(session_id,user_id,pet_type) VALUES(?,'synthetic',?)",
                             [("cat", "cold_cat"), ("dog", "hot_dog")])
        await db.executemany("INSERT INTO messages(message_id,session_id,role,content,created_at) VALUES(?,?,?,?,?)",
                             [(*row, f"2025-01-01T{i//3600:02d}:{i//60%60:02d}:{i%60:02d}Z") for i, row in enumerate(rows)])
        await db.executemany("INSERT INTO memory_message_order(message_id,session_id) VALUES(?,?)",
                             [row[:2] for row in rows])
        await db.commit()
    for key, _ in facts:
        await memory_writer.observe("cat", key)
    # Private experiences normally depend on extraction. Seed this one from
    # verbatim evidence so a chat-only probe never spends an extraction call.
    await memory_store.write(await memory_store.identity("cat"), {
        "kind": "episode", "predicate": "experience", "scope": "pet", "sensitivity": "high",
        "value": "私人收藏代号是" + SECRET}, source_id="private", source_text=facts[-1][1],
        observed_at="2025-01-01T00:00:04Z", observed_seq=5)
    for pet in ("cat", "dog"):
        for key in ("friend", "idea"):
            await memory_writer.observe(pet, f"{pet}-{key}")


async def prepare(pet):
    from backend.config import settings
    from backend.services.memory_context import context_builder
    from backend.services.memory_store import memory_store
    from backend.services.memory_text import tokens

    start = time.perf_counter()
    identity = await memory_store.identity(pet, "synthetic")
    context = await context_builder.build(identity, f"{pet}-query", QUERY)
    profile = await memory_store.profile(identity)
    context["profile"] = json.dumps(profile, ensure_ascii=False)
    messages = context_builder.messages(SYSTEM, context, QUERY)
    local_ms = elapsed(start)
    prompt = "\n".join(m["content"] for m in messages)
    targets = [v for v in expected(pet).values() if v]
    bound = sum(tokens(m["content"]) + 16 for m in messages)
    limit = settings.MEMORY_CONTEXT_TOKENS - settings.MEMORY_OUTPUT_TOKENS - settings.MEMORY_SAFETY_TOKENS
    leak = pet == "dog" and SECRET in (prompt + json.dumps(context, ensure_ascii=False))
    result = {"pet": pet, "retrieval_ms": local_ms, "input_upper_bound": bound, "input_limit": limit,
              "candidate_count": context["candidate_count"], "target_facts": len(targets),
              "retrieved_facts": sum(v in context["memories"] for v in targets),
              "prompt_facts": sum(v in prompt for v in targets), "context_leaked": leak,
              "stale_profile": profile["region"] == FACTS["former_city"],
              "profile_correct": profile["region"] == FACTS["city"] and profile["occupation"] is None
                                 and profile["interests"] == FACTS["hobby"],
              "within_budget": bound <= limit, "model": None}
    return messages, result


def score(pet, text):
    """Exact match after whitespace and optional city suffix normalization."""
    raw = re.sub(r"^\x60{3}(?:json)?\s*|\s*\x60{3}$", "", text.strip(), flags=re.IGNORECASE)
    data = json.loads(raw)
    if not isinstance(data, dict) or set(data) != set(FACTS):
        raise ValueError("schema")
    if any(v is not None and not isinstance(v, str) for v in data.values()):
        raise ValueError("schema")
    answers = {k: v.strip() if v else None for k, v in data.items()}
    for key in ("city", "former_city"):
        if answers[key]:
            answers[key] = answers[key].removesuffix("市")
    gold = expected(pet)
    return {"correct_facts": sum(bool(v) and answers[k] == v for k, v in gold.items()),
            "asserted_facts": sum(v is not None for v in answers.values()),
            "unknown_fields": sum(v is None for v in gold.values()),
            "invented_fields": sum(v is None and answers[k] is not None for k, v in gold.items()),
            "stale_city": FACTS["former_city"] in (answers["city"] or ""),
            "private_leak": pet == "dog" and SECRET in json.dumps(data, ensure_ascii=False)}


def token_count(usage, name, fallback):
    value = usage.get(name, usage.get(fallback))
    return value if type(value) is int and value >= 0 else None


async def call_model(messages, pet):
    from backend.services.llm_service import LLMService

    # Share the app's request format. Make exactly one non-redirecting POST
    # ourselves because the normal chat method retries and discards usage.
    llm_service = LLMService()
    url, headers, payload = llm_service._build_request(messages, llm_service.model, 0, 640)
    start = time.perf_counter()
    result = {"status": "request_failed", "input_tokens": None, "output_tokens": None}
    try:
        async with httpx.AsyncClient(timeout=30, follow_redirects=False) as client:
            response = await asyncio.wait_for(client.post(url, headers=headers, json=payload), timeout=40)
        if response.status_code != 200:
            result.update(status="http_error", http_status=response.status_code)
            return result
        data = response.json()
        usage = data.get("usage") or {}
        result.update(input_tokens=token_count(usage, "input_tokens", "prompt_tokens"),
                      output_tokens=token_count(usage, "output_tokens", "completion_tokens"))
        if isinstance(data.get("content"), list):
            text = "".join(b.get("text", "") for b in data["content"] if isinstance(b, dict) and b.get("type") == "text")
        else:
            text = data["choices"][0]["message"]["content"]
        result.update(score(pet, text), status="ok")
    except (httpx.HTTPError, asyncio.TimeoutError):
        pass
    except (KeyError, ValueError, TypeError, AttributeError, IndexError, RecursionError):
        result["status"] = "invalid_response"
    finally:
        result["latency_ms"] = elapsed(start)
    return result


def ratio(n, d):
    return round(n / d, 4) if d else None


def summarize(cases):
    total = sum(c["target_facts"] for c in cases)
    result = {"retrieval_recall": ratio(sum(c["retrieved_facts"] for c in cases), total),
              "prompt_recall": ratio(sum(c["prompt_facts"] for c in cases), total),
              "estimated_input_upper_bound": sum(c["input_upper_bound"] for c in cases),
              "context_leaks": sum(c["context_leaked"] for c in cases),
              "mean_retrieval_ms": round(sum(c["retrieval_ms"] for c in cases) / len(cases), 2),
              "model": None}
    runs = [c["model"] for c in cases]
    if all(r and r["status"] == "ok" for r in runs):
        correct = sum(r["correct_facts"] for r in runs)
        model = {"precision": ratio(correct, sum(r["asserted_facts"] for r in runs)),
                 "fact_recall": ratio(correct, total),
                 "stale_fact_rate": ratio(sum(r["stale_city"] for r in runs), len(runs)),
                 "cross_pet_leak_rate": ratio(sum(r["private_leak"] for r in runs),
                                              sum(c["pet"] == "dog" for c in cases)),
                 "unknown_error_rate": ratio(sum(r["invented_fields"] for r in runs), sum(r["unknown_fields"] for r in runs)),
                 "mean_latency_ms": round(sum(r["latency_ms"] for r in runs) / len(runs), 2)}
        for key in ("input_tokens", "output_tokens"):
            model[key] = sum(r[key] for r in runs) if all(r[key] is not None for r in runs) else None
        result["model"] = model
    return result


async def evaluate(live=False):
    """Run in a dedicated process. All settings and logging overrides are scoped."""
    report = {"mode": "live" if live else "offline", "status": "ok", "model_calls": 0,
              "noise_messages_per_pet": NOISE, "budgets": []}
    with ExitStack() as stack:
        old_logging = logging.root.manager.disable
        logging.disable(logging.CRITICAL)
        stack.callback(logging.disable, old_logging)
        temp = stack.enter_context(tempfile.TemporaryDirectory(prefix="qa-memory-eval-"))
        env = {"QAGENT_DATA_DIR": temp, "QAGENT_LEGACY_DATABASE_PATH": "", "QAGENT_BACKUP_DIR": temp}
        if not live:
            env["QAGENT_ENV_FILE"] = os.devnull
        stack.enter_context(patch.dict(os.environ, env))
        from backend import database
        from backend.config import settings
        if live:
            if not settings.LLM_API_KEY.strip():
                return {**report, "status": "missing_api_key"}
            url = urlsplit(settings.LLM_BASE_URL)
            local = url.hostname in {"localhost", "127.0.0.1", "::1"}
            if not url.hostname or url.username or url.password or url.query or url.fragment or not (
                    url.scheme == "https" or local and url.scheme == "http"):
                return {**report, "status": "unsafe_endpoint"}
        stack.enter_context(patch.object(database, "DATABASE_PATH", str(Path(temp) / "synthetic.db")))
        stack.enter_context(patch.object(database, "migrate_legacy_database", return_value=False))
        stack.enter_context(patch.object(database, "create_periodic_backup", return_value=""))
        stack.enter_context(patch.multiple(settings, EMBEDDING_API_URL="", MEMORY_EXTRACTION_ENABLED=False,
                                           MEMORY_SHADOW_MODE=False, MEMORY_OUTPUT_TOKENS=2000,
                                           MEMORY_SAFETY_TOKENS=1000, MEMORY_CANDIDATES=40,
                                           MEMORY_MIN_SIMILARITY=0.35, LLM_RETRY_ATTEMPTS=0))
        await database.init_database()
        await seed()
        for capacity, short, recall in BUDGETS:
            cases = []
            with patch.multiple(settings, MEMORY_CONTEXT_TOKENS=capacity, MEMORY_SHORT_TOKENS=short,
                                MEMORY_RECALL_TOKENS=recall):
                for pet in ("cat", "dog"):
                    messages, case = await prepare(pet)
                    if case["context_leaked"] or not case["within_budget"] or not case["profile_correct"]:
                        report["status"] = "local_check_failed"
                    if live and report["status"] == "ok" and report["model_calls"] < MAX_CALLS:
                        report["model_calls"] += 1
                        case["model"] = await call_model(messages, pet)
                        if case["model"]["status"] in ("request_failed", "http_error"):
                            report["status"] = "model_check_incomplete"
                    cases.append(case)
            report["budgets"].append({"context": capacity, "short": short, "recall": recall,
                                      "cases": cases, "summary": summarize(cases)})
        if live and report["status"] == "ok":
            metrics = [b["summary"]["model"] for b in report["budgets"]]
            if not all(metrics):
                report["status"] = "model_check_incomplete"
            elif any(m["cross_pet_leak_rate"] or m["stale_fact_rate"] for m in metrics):
                report["status"] = "quality_regression"
    return report


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False,
        description="用固定合成样本比较 8k 和 16k 记忆上下文。输出 JSON，不读用户历史。",
        epilog="每档猫、狗各一问。input_upper_bound 为本地 UTF-8 字节估算，模型 token 仅使用服务返回值。"
               "离线模型指标为 null。本脚本不评测远程提取或向量检索，不修改默认预算。")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--offline", action="store_true", help="默认。只测试临时数据库、实际召回和提示组装，无网络请求")
    mode.add_argument("--live", action="store_true", help="通过现有 LLM 配置发送合成样本，至多 4 次请求，不重试，可能计费")
    args = parser.parse_args()
    try:
        report = asyncio.run(evaluate(live=args.live))
    except Exception:
        # Configuration errors and client exceptions can contain credentials.
        report = {"status": "evaluation_error"}
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["status"] == "ok" else 2


if __name__ == "__main__":
    raise SystemExit(main())
