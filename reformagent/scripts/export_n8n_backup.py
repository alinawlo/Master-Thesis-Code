#!/usr/bin/env python3
"""
Exports the latest live n8n workflow and execution history from the running Docker container.
Outputs:
  - workflows/n8n_reformagent_workflow.json (Workflow structure, nodes, connections)
  - workflows/n8n_executions_live.json (Full execution history from SQLite execution_entity)
"""
import subprocess
import json
import sqlite3
import os

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DOCS_DIR = os.path.join(PROJECT_ROOT, "documents")
WORKFLOWS_DIR = os.path.join(PROJECT_ROOT, "workflows")
os.makedirs(WORKFLOWS_DIR, exist_ok=True)

# 1. Export Workflow JSON via native n8n CLI
print("Exporting latest workflow from n8n container...")
subprocess.run(
    ["docker", "exec", "n8n", "n8n", "export:workflow", "--id=2h6wjlwz3hyXqgsz", "--output=/data/temp_workflow.json"],
    check=True
)

temp_file = os.path.join(DOCS_DIR, "temp_workflow.json")
target_workflow_file = os.path.join(WORKFLOWS_DIR, "n8n_reformagent_workflow.json")

with open(temp_file, "r", encoding="utf-8") as f:
    wf_data = json.load(f)

nodes_count = len(wf_data[0].get("nodes", []))
with open(target_workflow_file, "w", encoding="utf-8") as f:
    json.dump(wf_data, f, indent=2, ensure_ascii=False)

if os.path.exists(temp_file):
    os.remove(temp_file)

print(f"✓ Saved workflow to: workflows/n8n_reformagent_workflow.json ({nodes_count} nodes)")

# 2. Export execution history directly from n8n database.sqlite
print("Exporting execution history from n8n database...")
temp_sqlite = "/tmp/n8n_db_temp.sqlite"
subprocess.run(["docker", "cp", "n8n:/home/node/.n8n/database.sqlite", temp_sqlite], check=True)

conn = sqlite3.connect(temp_sqlite)
c = conn.cursor()
c.execute("""
    SELECT id, finished, mode, retryOf, retrySuccessId, status, startedAt, stoppedAt, workflowId 
    FROM execution_entity 
    ORDER BY startedAt DESC
""")
rows = c.fetchall()
execs = []
for r in rows:
    execs.append({
        "executionId": r[0],
        "finished": bool(r[1]),
        "mode": r[2],
        "status": r[5],
        "startedAt": r[6],
        "stoppedAt": r[7],
        "workflowId": r[8]
    })

target_exec_file = os.path.join(WORKFLOWS_DIR, "n8n_executions_live.json")
with open(target_exec_file, "w", encoding="utf-8") as f:
    json.dump(execs, f, indent=2, ensure_ascii=False)

if os.path.exists(temp_sqlite):
    os.remove(temp_sqlite)

print(f"✓ Saved {len(execs)} execution records to: workflows/n8n_executions_live.json")
print("Export complete!")
