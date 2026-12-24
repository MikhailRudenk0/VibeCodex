"""Offline regression tests. Run with .venv/bin/python -B test/large-document.py."""

import io
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

from telethon import errors, types

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from large_document import stream_document  # noqa: E402

LIMIT = 30 * 1024 * 1024
REMOTE = dict(dcId=2, accessHash="456", reference="YWJj")
REJECTED = (ValueError, RuntimeError, OSError, EOFError, errors.RPCError)


def request(**changes):
    return dict(chatId=123, senderId=123, messageId=7, size=6, docId="12345", remote=None) | changes


class FakeClient:
    def __init__(self, *attempts):
        self.message = SimpleNamespace(
            id=7, chat_id=123, sender_id=123, out=False,
            document=types.Document(
                id=12345, access_hash=789, file_reference=b"fresh", date=None,
                mime_type="application/pdf", size=6, dc_id=2, attributes=[],
            ),
        )
        self.lookups = []
        self.downloads = []
        self.attempts = list(attempts) or [[b"abc", b"def"]]

    async def get_messages(self, entity, *, ids):
        self.lookups.append((entity, ids))
        return self.message

    async def iter_download(self, file, **options):
        self.downloads.append((file, options))
        for item in self.attempts.pop(0):
            if isinstance(item, Exception):
                raise item
            yield item


class LargeDocumentTests(unittest.IsolatedAsyncioTestCase):
    async def test_direct_reference(self):
        client, out = FakeClient(), io.BytesIO()
        await stream_document(client, request(remote=REMOTE), out)
        self.assertEqual(out.getvalue(), b"abcdef")
        self.assertEqual(client.lookups, [])
        self.assertEqual(len(client.downloads), 1)
        location, options = client.downloads[0]
        self.assertIsInstance(location, types.InputDocumentFileLocation)
        self.assertEqual((location.id, location.access_hash, location.file_reference, location.thumb_size),
                         (12345, 456, b"abc", ""))
        self.assertEqual(options["dc_id"], 2)

    async def test_exact_message_in_private_chat_and_supergroup(self):
        for chat, peer in [(123, None), (-1001234567890, -1001234567890)]:
            with self.subTest(chat=chat):
                client, out = FakeClient(), io.BytesIO()
                client.message.chat_id = chat
                await stream_document(client, request(chatId=chat), out)
                self.assertEqual(client.lookups, [(peer, 7)])
                self.assertEqual(client.downloads[0][0].file_reference, b"fresh")
                self.assertEqual(out.getvalue(), b"abcdef")

    async def test_mismatched_message_never_streams(self):
        for field, value in [
            ("id", 8), ("chat_id", 999), ("sender_id", 999), ("out", True),
            ("document", None), ("document.id", 999), ("document.size", 7),
            ("document.size", LIMIT + 1),
        ]:
            with self.subTest(field=field, value=value):
                client, out = FakeClient(), io.BytesIO()
                obj = client.message.document if "." in field else client.message
                setattr(obj, field.split(".")[-1], value)
                expected = None if value == LIMIT + 1 else 6
                with self.assertRaises(REJECTED):
                    await stream_document(client, request(size=expected), out)
                self.assertEqual(client.downloads, [])
                self.assertEqual(out.tell(), 0)

    async def test_expired_before_first_byte_refreshes_once(self):
        client = FakeClient([errors.FileReferenceExpiredError(None)], [b"abc", b"def"])
        out = io.BytesIO()
        await stream_document(client, request(remote=REMOTE), out)
        self.assertEqual(client.lookups, [(None, 7)])
        self.assertEqual([f.file_reference for f, _ in client.downloads], [b"abc", b"fresh"])
        self.assertEqual(out.getvalue(), b"abcdef")

    async def test_expired_after_partial_output_never_restarts(self):
        client = FakeClient([b"abc", errors.FileReferenceExpiredError(None)], [b"abcdef"])
        out = io.BytesIO()
        with self.assertRaises(REJECTED):
            await stream_document(client, request(remote=REMOTE), out)
        self.assertEqual(client.lookups, [])
        self.assertEqual(len(client.downloads), 1)
        self.assertEqual(out.getvalue(), b"abc")

    async def test_truncated_download(self):
        client, out = FakeClient([b"abc"]), io.BytesIO()
        with self.assertRaises(REJECTED):
            await stream_document(client, request(), out)
        self.assertEqual(out.getvalue(), b"abc")

    async def test_exact_limit_and_stream_overflow(self):
        chunk = b"A" * (512 * 1024)
        chunks = [chunk] * (LIMIT // len(chunk))
        client, out = FakeClient(chunks), io.BytesIO()
        await stream_document(client, request(remote=REMOTE, size=LIMIT), out)
        self.assertEqual(out.tell(), LIMIT)
        out.close()
        client, out = FakeClient(chunks + [b"B"]), io.BytesIO()
        client.message.document.size = LIMIT
        with self.assertRaises(REJECTED):
            await stream_document(client, request(remote=REMOTE, size=None), out)
        self.assertEqual(out.tell(), LIMIT, "reject the first excess byte before writing it")

    async def test_oversize_declaration(self):
        client, out = FakeClient(), io.BytesIO()
        with self.assertRaises(REJECTED):
            await stream_document(client, request(remote=REMOTE, size=LIMIT + 1), out)
        self.assertEqual(client.downloads, [])
        self.assertEqual(out.tell(), 0)


if __name__ == "__main__":
    unittest.main()
