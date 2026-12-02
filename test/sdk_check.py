"""Call the bridge with the official OpenAI, Anthropic and Gemini SDKs.

Run through test/e2e.mjs, which plays dots (each reply is "echo: <text>"):

    pip install openai anthropic google-genai
    E2E_EXTRA_CMD="python test/sdk_check.py" node test/e2e.mjs
"""

import os
import sys

import anthropic
import openai
from google import genai
from google.genai import types

BASE = os.environ["BRIDGE_URL"].rstrip("/")
KEY = os.environ["API_KEY"]
failures = 0


def check(name, condition, detail=""):
    global failures
    print("  ok  " if condition else "  FAIL", "[sdk]", name, "" if condition else str(detail)[:300])
    failures += 0 if condition else 1


oa = openai.OpenAI(base_url=BASE + "/v1", api_key=KEY)
r = oa.chat.completions.create(model="dots", messages=[{"role": "user", "content": "sdk chat"}])
check("openai chat.completions", r.choices[0].message.content == "echo: sdk chat", r)
r = oa.responses.create(model="dots", input="sdk resp")
check("openai responses.create", r.output_text == "echo: sdk resp", r)
with oa.responses.stream(model="dots", input="sdk resp stream") as s:
    final = s.get_final_response()
check("openai responses.stream", final.output[-1].content[0].text == "echo: sdk resp stream", final)

an = anthropic.Anthropic(base_url=BASE, api_key=KEY)
m = an.messages.create(model="claude-sonnet-4-5", max_tokens=1024, messages=[{"role": "user", "content": "sdk anth"}])
check("anthropic messages.create", m.content[0].text == "echo: sdk anth", m)
with an.messages.stream(model="claude-sonnet-4-5", max_tokens=1024, messages=[{"role": "user", "content": "sdk anth stream"}]) as s:
    text = s.get_final_text()
check("anthropic messages.stream", text.endswith("echo: sdk anth stream"), text)
t = an.messages.count_tokens(model="claude-sonnet-4-5", messages=[{"role": "user", "content": "12345678"}])
check("anthropic count_tokens", t.input_tokens == 2, t)

gm = genai.Client(api_key=KEY, http_options=types.HttpOptions(base_url=BASE))
g = gm.models.generate_content(model="gemini-2.5-pro", contents="sdk gem")
check("google-genai generate_content", g.text == "echo: sdk gem", g)
text = "".join(c.text or "" for c in gm.models.generate_content_stream(model="gemini-2.5-pro", contents="sdk gem stream"))
check("google-genai generate_content_stream", text.endswith("echo: sdk gem stream"), text)

# Tool passthrough: e2e.mjs's dot answers "call:<tool> <path>" with a tool call.
schema = {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}

chat_tools = [{"type": "function", "function": {"name": "read_file", "description": "Read a file", "parameters": schema}}]
msgs = [{"role": "user", "content": "call:read_file x.txt"}]
r = oa.chat.completions.create(model="dots", messages=msgs, tools=chat_tools)
call = r.choices[0].message.tool_calls[0] if r.choices[0].message.tool_calls else None
check("openai chat tool_calls", call is not None and call.function.name == "read_file", r)
msgs += [r.choices[0].message.model_dump(exclude_none=True), {"role": "tool", "tool_call_id": call.id, "content": "X-DATA"}]
r = oa.chat.completions.create(model="dots", messages=msgs, tools=chat_tools)
check("openai chat tool result round trip", "X-DATA" in (r.choices[0].message.content or ""), r)

resp_tools = [{"type": "function", "name": "read_file", "description": "Read a file", "parameters": schema}]
with oa.responses.stream(model="dots", input="call:read_file y.txt", tools=resp_tools) as s:
    final = s.get_final_response()
# Progress from dots arrives as commentary messages before the function call.
fc = next((o for o in final.output if o.type == "function_call"), None)
check("openai responses.stream function_call", fc is not None and fc.name == "read_file", final)
r = oa.responses.create(
    model="dots",
    tools=resp_tools,
    input=[{"role": "user", "content": "call:read_file y.txt"}, fc.model_dump(exclude_none=True), {"type": "function_call_output", "call_id": fc.call_id, "output": "Y-DATA"}],
)
check("openai responses tool result round trip", "Y-DATA" in r.output_text, r)

anth_tools = [{"name": "read_file", "description": "Read a file", "input_schema": schema}]
amsgs = [{"role": "user", "content": "call:read_file z.txt"}]
with an.messages.stream(model="claude-sonnet-4-5", max_tokens=1024, messages=amsgs, tools=anth_tools) as s:
    m = s.get_final_message()
use = next((b for b in m.content if b.type == "tool_use"), None)
check("anthropic stream tool_use", m.stop_reason == "tool_use" and use is not None and use.input == {"path": "z.txt"}, m)
amsgs += [{"role": "assistant", "content": [b.model_dump(exclude_none=True) for b in m.content]}, {"role": "user", "content": [{"type": "tool_result", "tool_use_id": use.id, "content": "Z-DATA"}]}]
m = an.messages.create(model="claude-sonnet-4-5", max_tokens=1024, messages=amsgs, tools=anth_tools)
check("anthropic tool result round trip", "Z-DATA" in m.content[0].text, m)

print(f"[sdk] {'all passed' if not failures else f'{failures} failed'}")
sys.exit(1 if failures else 0)
