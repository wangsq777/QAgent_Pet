"""
工具调用执行器 - 支持 Agent 调用各种工具
"""
import inspect
import re
import json
from typing import Optional, Dict, Any, List, Callable
from dataclasses import dataclass


# 工具参数验证规则
TOOL_ARG_SCHEMAS = {
    "query_weather": {
        "location": {"type": str, "max_length": 50, "pattern": r'^[一-龥a-zA-Z\s\-]+$'}
    },
    "list_bookshelf": {},
    "get_reading_progress": {"book_id": {"type": str, "max_length": 128}},
    "open_book": {"book_id": {"type": str, "max_length": 128, "required": True}},
}


@dataclass
class ToolResult:
    """工具执行结果"""
    success: bool
    result: Any = None
    error: str = None


@dataclass(frozen=True)
class LocalToolContext:
    """Provided by the authenticated route, never decoded from a tool's arguments."""
    db: Any
    user_id: str


class ToolExecutor:
    """工具调用执行器"""

    def __init__(self):
        self._tools: Dict[str, Callable] = {}
        self._local_only = set()

    def register(self, name: str, func: Callable, *, local_only: bool = False):
        """注册工具"""
        self._tools[name] = func
        if local_only:
            self._local_only.add(name)

    async def execute(self, tool_name: str, args: Dict[str, Any], *,
                      context: Optional[LocalToolContext] = None) -> ToolResult:
        """执行工具调用"""
        if not isinstance(tool_name, str) or tool_name not in self._tools:
            return ToolResult(success=False, error=f"未知工具: {tool_name}")
        if tool_name in self._local_only and not isinstance(context, LocalToolContext):
            return ToolResult(False, error="仅限已授权的本地指令")
        if not isinstance(args, dict):
            return ToolResult(False, error="参数必须是对象")

        # 参数验证
        schema = TOOL_ARG_SCHEMAS.get(tool_name)
        if schema is not None:
            if args.keys() - schema.keys():
                return ToolResult(False, error="未知参数")
            for key, rules in schema.items():
                if rules.get("required") and not args.get(key):
                    return ToolResult(False, error=f"缺少参数: {key}")
                if key in args:
                    value = args[key]
                    if not isinstance(value, rules["type"]):
                        return ToolResult(False, None, f"参数类型错误: {key}")
                    if len(str(value)) > rules.get("max_length", 100):
                        return ToolResult(False, None, f"参数过长: {key}")
                    if "pattern" in rules and not re.match(rules["pattern"], str(value)):
                        return ToolResult(False, None, f"参数格式非法: {key}")

        try:
            func = self._tools[tool_name]
            result = func(context, **args) if tool_name in self._local_only else func(**args)
            if inspect.isawaitable(result):
                result = await result
            return ToolResult(success=True, result=result)
        except Exception as e:
            return ToolResult(success=False, error=str(e))
    
    @staticmethod
    def parse_tool_calls(text: str) -> List[Dict[str, Any]]:
        """
        从 LLM 输出中解析工具调用
        支持多种格式：
        1. [TOOL_CALL] {tool: "xxx", args: {...}} [/TOOL_CALL]
        2. tool: xxx\nargs: {...}
        3. {"tool": "xxx", "args": {...}}
        """
        tool_calls = []
        
        # 格式1: [TOOL_CALL] ... [/TOOL_CALL]
        pattern1 = r'\[TOOL_CALL\]\s*(\{[\s\S]*?\})\s*\[/TOOL_CALL\]'
        for match in re.finditer(pattern1, text, re.IGNORECASE):
            try:
                data = json.loads(match.group(1))
                if isinstance(data, dict) and isinstance(data.get('tool'), str):
                    tool_calls.append({
                        'tool': data['tool'],
                        'args': data.get('args', {})
                    })
            except json.JSONDecodeError:
                continue
        
        # 格式2: JSON 对象
        pattern2 = r'\{\s*"tool"\s*:\s*"([^"]+)"[\s\S]*?"args"\s*:\s*(\{[\s\S]*?\})'
        # A wrapped JSON call already matched above must not run twice.
        for match in re.finditer(pattern2, re.sub(pattern1, '', text, flags=re.IGNORECASE)):
            try:
                tool_name = match.group(1)
                args = json.loads(match.group(2))
                tool_calls.append({
                    'tool': tool_name,
                    'args': args
                })
            except json.JSONDecodeError:
                continue
        
        return tool_calls
    
    @staticmethod
    def remove_tool_calls(text: str) -> str:
        """从回复中移除工具调用部分，只保留文本回复"""
        # 移除 [TOOL_CALL] 块
        text = re.sub(r'\[TOOL_CALL\]\s*\{[\s\S]*?\}\s*\[/TOOL_CALL\]', '', text, flags=re.IGNORECASE)
        # 移除独立的 JSON 工具调用
        text = re.sub(r'\{\s*"tool"\s*:\s*"[^"]+"(?:[^}]|\}[^,])\}', '', text)
        # 清理多余空白
        text = re.sub(r'\n{3,}', '\n\n', text)
        return text.strip()


# 全局工具执行器实例
tool_executor = ToolExecutor()
