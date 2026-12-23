from fastapi import APIRouter, HTTPException

from ..database import db_session
from ..services.task_runner import task_manager

router = APIRouter(prefix="/api/tasks", tags=["tasks"])


@router.get("")
def list_tasks(project_id: str | None = None, limit: int = 80):
    with db_session() as conn:
        if project_id:
            rows = conn.execute(
                "SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at DESC LIMIT ?",
                (project_id, limit),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
    return [task_manager._serialize_task(r) for r in rows]


@router.post("/{task_id}/retry")
def retry_task(task_id: str):
    try:
        return task_manager.retry(task_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="任务不存在")


@router.delete("/completed")
def clear_completed_tasks():
    with db_session() as conn:
        conn.execute("DELETE FROM tasks WHERE status IN ('succeeded', 'failed')")
    return {"ok": True}
