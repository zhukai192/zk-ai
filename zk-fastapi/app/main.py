from fastapi import FastAPI

from app.routers import auth, users

app = FastAPI(title="zk-fastapi", version="1.0.0")

app.include_router(auth.router, prefix="/auth", tags=["auth"])
app.include_router(users.router, prefix="/users", tags=["users"])


@app.get("/health")
async def health_check() -> dict[str, str]:
    return {"status": "ok"}
