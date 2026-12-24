"""One Telegram document, supplied by the bot over stdin. Stdout is binary only."""

import asyncio
import base64
import json
import logging
import os
from pathlib import Path
import sys
from contextlib import asynccontextmanager

from telethon import TelegramClient, errors, types

LIMIT = 30 * 1024 * 1024


def application(path):
    values = {}
    for line in Path(path).read_text().splitlines():
        key, sep, value = line.partition("=")
        if sep and key.strip() in {"TELEGRAM_API_ID", "TELEGRAM_API_HASH"}:
            values[key.strip()] = value.strip().strip("\"'")
    return int(values["TELEGRAM_API_ID"]), values["TELEGRAM_API_HASH"]


@asynccontextmanager
async def bot_client(request):
    token = request["token"]
    bot_id = int(token.partition(":")[0])
    directory = Path(request["sessionDir"])
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    client = TelegramClient(
        str(directory / f"bot-{bot_id}.session"), *application(request["apiFile"]),
        receive_updates=False, request_retries=2, connection_retries=2,
        flood_sleep_threshold=5, timeout=10,
    )
    client.session.save_entities = False
    try:
        await client.start(bot_token=token)
        me = await client.get_me()
        if not me or not me.bot or me.id != bot_id:
            raise ValueError("Wrong bot session")
        yield client
    finally:
        await client.disconnect()


async def stream_document(client, request, out):
    size = request["size"]
    doc_id = int(request["docId"])
    if size is not None and not 0 < size <= LIMIT:
        raise ValueError("Invalid size")
    written = 0

    async def transfer(source, dc_id):
        nonlocal written
        async for part in client.iter_download(source, dc_id=dc_id, request_size=512 * 1024):
            written += len(part)
            if written > LIMIT or (size is not None and written > size):
                raise ValueError("Excess bytes")
            out.write(part)
        if not written or written != size:
            raise ValueError("Incomplete file")

    remote = request["remote"]
    if remote and size is not None:
        location = types.InputDocumentFileLocation(
            id=doc_id, access_hash=int(remote["accessHash"]),
            file_reference=base64.b64decode(remote["reference"], validate=True), thumb_size="",
        )
        try:
            await transfer(location, remote["dcId"])
            return
        except (errors.FileReferenceExpiredError, errors.FilerefUpgradeNeededError,
                errors.FileReferenceInvalidError, errors.LocationInvalidError):
            if written:
                raise

    # An obsolete reference can only be refreshed from this exact incoming update.
    chat_id = request["chatId"]
    peer = chat_id if chat_id <= -1000000000000 else None
    msg = await client.get_messages(peer, ids=request["messageId"])
    if (not msg or msg.id != request["messageId"] or msg.chat_id != chat_id
            or msg.sender_id != request["senderId"] or msg.out or not msg.document
            or msg.document.id != doc_id or not 0 < msg.document.size <= LIMIT
            or (size is not None and msg.document.size != size)):
        raise ValueError("Mismatched document")
    size = msg.document.size
    await transfer(msg.document, msg.document.dc_id)


async def main():
    request = json.load(sys.stdin)
    async with bot_client(request) as client:
        await stream_document(client, request, sys.stdout.buffer)
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    os.umask(0o077)
    logging.disable(logging.CRITICAL)
    try:
        asyncio.run(main())
    except Exception:
        # Never surface a token, file reference, or session data in a traceback.
        sys.exit(1)
