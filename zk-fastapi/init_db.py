"""Create database tables. Run once before or after first start."""

import asyncio

from app.database import init_db


async def main() -> None:
    await init_db()
    print("Database tables created successfully.")


if __name__ == "__main__":
    asyncio.run(main())
