from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..database import db_session
from ..services.task_runner import task_manager

router = APIRouter(prefix="/api/tasks", tags=["tasks"])


class RecoverTaskBody(BaseModel):
    remote_task_id: str | None = None


class TaskConcurrencyBody(BaseModel):
    image: int | None = None
    video: int | None = None
    other: int | None = None


@router.get("/concurrency")
def get_task_concurrency():
    return task_manager.get_concurrency_config()


@router.put("/concurrency")
async def update_task_concurrency(body: TaskConcurrencyBody):
    return await task_manager.update_concurrency_config(
        image=body.image,
        video=body.video,
        other=body.other,
    )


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


@router.post("/{task_id}/recover")
async def recover_task(task_id: str, body: RecoverTaskBody | None = None):
    try:
        return await task_manager.recover_video_task(
            task_id, remote_task_id_override=body.remote_task_id if body else None
        )
    except KeyError:
        raise HTTPException(status_code=404, detail="任务不存在")
    except (ValueError, RuntimeError, NotImplementedError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.delete("/completed")
def clear_completed_tasks():
    with db_session() as conn:
        conn.execute("DELETE FROM tasks WHERE status IN ('succeeded', 'failed')")
    return {"ok": True}
