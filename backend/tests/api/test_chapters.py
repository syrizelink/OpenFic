# -*- coding: utf-8 -*-
"""
Chapter API 测试。
"""

import pytest
from httpx import AsyncClient

from app.storage.models.chapter import Chapter
from app.storage.models.chapter_summary import ChapterSummary
from app.storage.models.project import Project
from app.storage.models.volume import Volume
from app.storage.repos.chapter_summary_repo import (
    SUMMARY_STATUS_READY,
    SUMMARY_TYPE_LONG_TERM,
)
from app.storage.services import chapter_service


async def _create_project(client: AsyncClient) -> tuple[str, str]:
    response = await client.post(
        "/api/v1/projects",
        data={"title": "测试小说"},
    )
    assert response.status_code == 201
    project_id = response.json()["id"]
    volumes = (await client.get(f"/api/v1/projects/{project_id}/volumes")).json()
    assert len(volumes) == 1
    return project_id, volumes[0]["id"]


async def _create_chapter(
    client: AsyncClient,
    project_id: str,
    volume_id: str,
    *,
    title: str,
    content: str = "",
    word_count: int | None = None,
) -> dict:
    payload: dict = {"volume_id": volume_id, "title": title, "content": content}
    if word_count is not None:
        payload["word_count"] = word_count
    response = await client.post(
        f"/api/v1/projects/{project_id}/chapters",
        json=payload,
    )
    assert response.status_code == 201
    return response.json()


def _chapters_from_tree(tree: dict) -> list[dict]:
    return [chapter for volume in tree["volumes"] for chapter in volume["chapters"]]


@pytest.mark.asyncio
async def test_create_chapter(client: AsyncClient) -> None:
    """测试创建章节。"""
    project_id, volume_id = await _create_project(client)

    data = await _create_chapter(
        client,
        project_id,
        volume_id,
        title="第一章",
        content="这是第一章的内容。",
    )

    assert data["title"] == "第一章"
    assert data["content"] == "这是第一章的内容。"
    assert data["project_id"] == project_id
    assert data["volume_id"] == volume_id
    assert data["order"] == 1
    assert data["word_count"] > 0
    assert "id" in data
    assert "created_at" in data
    assert "updated_at" in data


@pytest.mark.asyncio
async def test_create_chapter_empty_content(client: AsyncClient) -> None:
    """测试创建空内容的章节。"""
    project_id, volume_id = await _create_project(client)

    data = await _create_chapter(client, project_id, volume_id, title="空章节")

    assert data["title"] == "空章节"
    assert data["content"] == ""
    assert data["word_count"] == 0


@pytest.mark.asyncio
async def test_create_chapter_rejects_content_over_line_limit(client: AsyncClient) -> None:
    project_id, volume_id = await _create_project(client)

    response = await client.post(
        f"/api/v1/projects/{project_id}/chapters",
        json={
            "volume_id": volume_id,
            "title": "超限章节",
            "content": "\n".join("内容" for _ in range(2001)),
        },
    )

    assert response.status_code == 400
    assert "内容超出限制" in response.json()["detail"]
    tree = (await client.get(f"/api/v1/projects/{project_id}/chapters")).json()
    assert tree["total_chapters"] == 0


@pytest.mark.asyncio
async def test_create_chapter_validation_errors(client: AsyncClient) -> None:
    """测试创建章节时的校验错误。"""
    project_id, volume_id = await _create_project(client)

    empty_title = await client.post(
        f"/api/v1/projects/{project_id}/chapters",
        json={"volume_id": volume_id, "title": ""},
    )
    missing_volume = await client.post(
        f"/api/v1/projects/{project_id}/chapters",
        json={"title": "第一章"},
    )

    assert empty_title.status_code == 422
    assert missing_volume.status_code == 422


@pytest.mark.asyncio
async def test_create_chapter_project_or_volume_not_found(client: AsyncClient) -> None:
    """测试在不存在的项目或卷下创建章节。"""
    missing_project = await client.post(
        "/api/v1/projects/nonexistent/chapters",
        json={"volume_id": "missing", "title": "测试章节"},
    )
    project_id, _volume_id = await _create_project(client)
    missing_volume = await client.post(
        f"/api/v1/projects/{project_id}/chapters",
        json={"volume_id": "missing", "title": "测试章节"},
    )

    assert missing_project.status_code == 404
    assert missing_volume.status_code == 404


@pytest.mark.asyncio
async def test_list_chapters_empty(client: AsyncClient) -> None:
    """测试获取空的卷-章树。"""
    project_id, volume_id = await _create_project(client)

    response = await client.get(f"/api/v1/projects/{project_id}/chapters")

    assert response.status_code == 200
    data = response.json()
    assert data["total_chapters"] == 0
    assert len(data["volumes"]) == 1
    assert data["volumes"][0]["id"] == volume_id
    assert data["volumes"][0]["chapters"] == []


@pytest.mark.asyncio
async def test_list_chapters(client: AsyncClient) -> None:
    """测试获取章节树（精简版，不含正文）。"""
    project_id, volume_id = await _create_project(client)
    for i in range(3):
        await _create_chapter(
            client,
            project_id,
            volume_id,
            title=f"第{i + 1}章",
            content=f"章节{i + 1}的内容",
        )

    response = await client.get(f"/api/v1/projects/{project_id}/chapters")

    assert response.status_code == 200
    data = response.json()
    items = data["volumes"][0]["chapters"]
    assert data["total_chapters"] == 3
    assert [item["order"] for item in items] == [1, 2, 3]
    assert all("content" not in item for item in items)
    item = items[0]
    assert item["volume_id"] == volume_id
    for key in [
        "id",
        "project_id",
        "title",
        "word_count",
        "order",
        "created_at",
        "updated_at",
    ]:
        assert key in item


@pytest.mark.asyncio
async def test_search_mention_candidates_returns_empty_items_for_blank_query(
    client: AsyncClient,
) -> None:
    project_id, volume_id = await _create_project(client)
    await _create_chapter(
        client,
        project_id,
        volume_id,
        title="序章",
        content="内容",
    )

    response = await client.get(
        f"/api/v1/projects/{project_id}/mentions",
        params={"query": "   "},
    )

    assert response.status_code == 200
    assert response.json() == {"items": []}


@pytest.mark.asyncio
async def test_search_mention_candidates_matches_volume_and_chapter_titles(
    client: AsyncClient,
) -> None:
    project_id, volume_id = await _create_project(client)
    await _create_chapter(
        client,
        project_id,
        volume_id,
        title="夜航",
        content="内容",
    )

    response = await client.get(
        f"/api/v1/projects/{project_id}/mentions",
        params={"query": "第一卷"},
    )

    assert response.status_code == 200
    items = response.json()["items"]
    assert any(
        item["kind"] == "volume"
        and item["id"] == volume_id
        and item["title"] == "第一卷"
        and item["label"] == "第一卷"
        for item in items
    )
    assert any(
        item["kind"] == "chapter"
        and item["title"] == "夜航"
        and item["label"] == "夜航"
        and item["description"] == "第一卷"
        for item in items
    )


@pytest.mark.asyncio
async def test_get_and_update_chapter(client: AsyncClient) -> None:
    """测试获取和更新章节。"""
    await client.patch("/api/v1/settings", json={"human_ai_collaboration": False})
    project_id, volume_id = await _create_project(client)
    chapter = await _create_chapter(
        client,
        project_id,
        volume_id,
        title="原标题",
        content="原内容",
    )

    get_response = await client.get(f"/api/v1/chapters/{chapter['id']}")
    assert get_response.status_code == 200
    assert get_response.json()["volume_id"] == volume_id

    update_response = await client.patch(
        f"/api/v1/chapters/{chapter['id']}",
        json={"title": "新标题", "content": "新内容", "word_count": 200},
    )
    assert update_response.status_code == 200
    data = update_response.json()
    assert data["title"] == "新标题"
    assert data["content"] == "新内容"
    assert data["word_count"] == 200


@pytest.mark.asyncio
async def test_update_chapter_rejects_content_over_line_limit(client: AsyncClient) -> None:
    project_id, volume_id = await _create_project(client)
    chapter = await _create_chapter(
        client,
        project_id,
        volume_id,
        title="原章节",
        content="原内容",
    )

    response = await client.patch(
        f"/api/v1/chapters/{chapter['id']}",
        json={"content": "\n".join("内容" for _ in range(2001))},
    )

    assert response.status_code == 400
    assert "内容超出限制" in response.json()["detail"]
    unchanged = await client.get(f"/api/v1/chapters/{chapter['id']}")
    assert unchanged.json()["content"] == "原内容"


@pytest.mark.asyncio
async def test_chapter_not_found(client: AsyncClient) -> None:
    """测试不存在章节的响应。"""
    get_response = await client.get("/api/v1/chapters/nonexistent")
    update_response = await client.patch(
        "/api/v1/chapters/nonexistent",
        json={"title": "新标题"},
    )
    delete_response = await client.delete("/api/v1/chapters/nonexistent")

    assert get_response.status_code == 404
    assert update_response.status_code == 404
    assert delete_response.status_code == 404


@pytest.mark.asyncio
async def test_delete_chapter_updates_orders_and_stats(client: AsyncClient) -> None:
    """测试删除章节后顺序和统计更新。"""
    project_id, volume_id = await _create_project(client)
    chapters = [
        await _create_chapter(
            client, project_id, volume_id, title=f"第{i + 1}章", content="内容"
        )
        for i in range(3)
    ]

    response = await client.delete(f"/api/v1/chapters/{chapters[1]['id']}")

    assert response.status_code == 204
    tree = (await client.get(f"/api/v1/projects/{project_id}/chapters")).json()
    items = tree["volumes"][0]["chapters"]
    assert [item["id"] for item in items] == [chapters[0]["id"], chapters[2]["id"]]
    assert [item["order"] for item in items] == [1, 2]
    assert tree["volumes"][0]["chapter_count"] == 2
    project = (await client.get(f"/api/v1/projects/{project_id}")).json()
    assert project["chapter_count"] == 2


@pytest.mark.asyncio
async def test_batch_get_chapters_preserves_order_and_scopes_to_project(
    client: AsyncClient,
) -> None:
    project_a, volume_a = await _create_project(client)
    project_b, volume_b = await _create_project(client)
    ch1 = await _create_chapter(client, project_a, volume_a, title="第一章", content="内容一")
    ch2 = await _create_chapter(client, project_a, volume_a, title="第二章", content="内容二")
    ch_other = await _create_chapter(client, project_b, volume_b, title="他项目", content="他内容")

    response = await client.post(
        f"/api/v1/projects/{project_a}/chapters/batch-get",
        json={"chapter_ids": [ch2["id"], "missing-id", ch_other["id"], ch1["id"], ch2["id"]]},
    )

    assert response.status_code == 200
    data = response.json()
    assert [item["id"] for item in data] == [ch2["id"], ch1["id"]]
    assert [item["content"] for item in data] == ["内容二", "内容一"]

    missing_project_response = await client.post(
        "/api/v1/projects/nonexistent-project/chapters/batch-get",
        json={"chapter_ids": [ch1["id"]]},
    )
    assert missing_project_response.status_code == 404


@pytest.mark.asyncio
async def test_batch_delete_is_atomic_and_updates_orders_and_stats(client: AsyncClient) -> None:
    project_id, volume_id = await _create_project(client)
    chapters = [
        await _create_chapter(client, project_id, volume_id, title=str(i), word_count=10)
        for i in range(5)
    ]
    url = f"/api/v1/projects/{project_id}/chapters/batch-delete"
    invalid = await client.post(url, json={"chapter_ids": [chapters[0]["id"], "missing"]})
    assert invalid.status_code == 404
    assert (await client.get(f"/api/v1/projects/{project_id}/chapters")).json()["total_chapters"] == 5
    response = await client.post(url, json={"chapter_ids": [chapters[1]["id"], chapters[3]["id"]]})
    assert response.status_code == 204
    tree = (await client.get(f"/api/v1/projects/{project_id}/chapters")).json()
    assert [item["id"] for item in tree["volumes"][0]["chapters"]] == [chapters[i]["id"] for i in (0, 2, 4)]
    assert [item["order"] for item in tree["volumes"][0]["chapters"]] == [1, 2, 3]
    assert tree["volumes"][0]["chapter_count"] == 3
    project = (await client.get(f"/api/v1/projects/{project_id}")).json()
    assert (project["chapter_count"], project["word_count"]) == (3, 30)


@pytest.mark.asyncio
async def test_batch_move_preserves_project_order_and_skips_target_chapters(client: AsyncClient) -> None:
    project_id, source = await _create_project(client)
    target = (await client.post(f"/api/v1/projects/{project_id}/volumes", json={"title": "第二卷"})).json()["id"]
    chapters = [await _create_chapter(client, project_id, source, title=str(i)) for i in range(4)]
    existing = await _create_chapter(client, project_id, target, title="已有")
    response = await client.post(
        f"/api/v1/projects/{project_id}/chapters/batch-move",
        json={"chapter_ids": [chapters[3]["id"], existing["id"], chapters[1]["id"]], "volume_id": target},
    )
    assert response.status_code == 204
    tree = (await client.get(f"/api/v1/projects/{project_id}/chapters")).json()
    source_items, target_items = [volume["chapters"] for volume in tree["volumes"]]
    assert [item["id"] for item in source_items] == [chapters[0]["id"], chapters[2]["id"]]
    assert [item["order"] for item in source_items] == [1, 2]
    assert [item["id"] for item in target_items] == [existing["id"], chapters[1]["id"], chapters[3]["id"]]
    assert [item["order"] for item in target_items] == [1, 2, 3]
    assert [volume["chapter_count"] for volume in tree["volumes"]] == [2, 3]


@pytest.mark.asyncio
async def test_batch_delete_one_thousand_chapters(client: AsyncClient, session) -> None:
    project_id, volume_id = await _create_project(client)
    chapters = [
        Chapter(project_id=project_id, volume_id=volume_id, title=str(i), order=i, word_count=1)
        for i in range(1, 1002)
    ]
    session.add_all(chapters)
    await session.commit()
    response = await client.post(
        f"/api/v1/projects/{project_id}/chapters/batch-delete",
        json={"chapter_ids": [chapter.id for chapter in chapters[:1000]]},
    )
    assert response.status_code == 204
    tree = (await client.get(f"/api/v1/projects/{project_id}/chapters")).json()
    assert tree["total_chapters"] == 1
    assert tree["volumes"][0]["chapters"][0]["order"] == 1


@pytest.mark.asyncio
async def test_delete_reordered_chapter_updates_orders(client: AsyncClient) -> None:
    """测试删除章节时能安全收紧已重排章节的顺序。"""
    project_id, volume_id = await _create_project(client)
    chapters = [
        await _create_chapter(client, project_id, volume_id, title=f"第{i + 1}章")
        for i in range(4)
    ]
    reordered_ids = [
        chapters[0]["id"],
        chapters[2]["id"],
        chapters[1]["id"],
        chapters[3]["id"],
    ]
    reorder_response = await client.post(
        "/api/v1/chapters/reorder",
        json={"volume_id": volume_id, "chapter_ids": reordered_ids},
    )
    assert reorder_response.status_code == 200

    response = await client.delete(f"/api/v1/chapters/{chapters[0]['id']}")

    assert response.status_code == 204
    tree = (await client.get(f"/api/v1/projects/{project_id}/chapters")).json()
    items = tree["volumes"][0]["chapters"]
    assert [item["id"] for item in items] == reordered_ids[1:]
    assert [item["order"] for item in items] == [1, 2, 3]


@pytest.mark.asyncio
@pytest.mark.parametrize("batch", [False, True])
async def test_delete_chapter_removes_summary_and_affected_long_term_summaries(
    client: AsyncClient, session, batch: bool
) -> None:
    project_id, volume_id = await _create_project(client)
    chapters = [
        await _create_chapter(
            client,
            project_id,
            volume_id,
            title=f"第{i + 1}章",
            content="内容",
            word_count=800,
        )
        for i in range(30)
    ]

    for chapter in chapters:
        session.add(
            ChapterSummary(
                project_id=project_id,
                summary_type="chapter",
                status=SUMMARY_STATUS_READY,
                chapter_id=chapter["id"],
                chapter_order=chapter["order"],
                start_order=chapter["order"],
                end_order=chapter["order"],
                summary=f"章节摘要{chapter['order']}",
                source_content_normalized=chapter["content"],
            )
        )

    for start_order, end_order in ((1, 10), (11, 20), (21, 30)):
        session.add(
            ChapterSummary(
                project_id=project_id,
                summary_type=SUMMARY_TYPE_LONG_TERM,
                status=SUMMARY_STATUS_READY,
                start_order=start_order,
                end_order=end_order,
                summary=f"区间摘要{start_order}-{end_order}",
            )
        )
    await session.commit()

    if batch:
        response = await client.post(
            f"/api/v1/projects/{project_id}/chapters/batch-delete",
            json={"chapter_ids": [chapters[10]["id"], chapters[20]["id"]]},
        )
    else:
        response = await client.delete(f"/api/v1/chapters/{chapters[10]['id']}")

    assert response.status_code == 204

    chapter_list = await client.get(
        f"/api/v1/projects/{project_id}/chapter-context/summaries/chapters"
    )
    assert chapter_list.status_code == 200
    assert all(
        item["chapter_id"] != chapters[10]["id"]
        for item in chapter_list.json()["items"]
    )
    if batch:
        assert all(item["chapter_id"] != chapters[20]["id"] for item in chapter_list.json()["items"])

    long_term_list = await client.get(
        f"/api/v1/projects/{project_id}/chapter-context/summaries/long-term"
    )
    assert long_term_list.status_code == 200
    assert [
        (item["start_order"], item["end_order"])
        for item in long_term_list.json()["items"]
    ] == [(1, 10)]


@pytest.mark.asyncio
async def test_delete_chapter_in_later_volume_keeps_prior_long_term_summaries(
    client: AsyncClient, session
) -> None:
    project_id, first_volume_id = await _create_project(client)
    second_volume_response = await client.post(
        f"/api/v1/projects/{project_id}/volumes",
        json={"title": "第二卷"},
    )
    assert second_volume_response.status_code == 201
    second_volume_id = second_volume_response.json()["id"]

    for order in range(10):
        await _create_chapter(
            client,
            project_id,
            first_volume_id,
            title=f"第{order + 1}章",
            content="内容",
            word_count=800,
        )
    second_volume_chapters = [
        await _create_chapter(
            client,
            project_id,
            second_volume_id,
            title=f"第{order + 1}章",
            content="内容",
            word_count=800,
        )
        for order in range(10)
    ]

    for start_order, end_order in ((1, 10), (11, 20)):
        session.add(
            ChapterSummary(
                project_id=project_id,
                summary_type=SUMMARY_TYPE_LONG_TERM,
                status=SUMMARY_STATUS_READY,
                start_order=start_order,
                end_order=end_order,
                summary=f"区间摘要{start_order}-{end_order}",
            )
        )
    await session.commit()

    response = await client.delete(
        f"/api/v1/chapters/{second_volume_chapters[0]['id']}"
    )

    assert response.status_code == 204
    long_term_list = await client.get(
        f"/api/v1/projects/{project_id}/chapter-context/summaries/long-term"
    )
    assert long_term_list.status_code == 200
    assert [
        (item["start_order"], item["end_order"])
        for item in long_term_list.json()["items"]
    ] == [(1, 10)]


@pytest.mark.asyncio
async def test_delete_project_cascades_chapters_and_volumes(
    client: AsyncClient,
) -> None:
    """测试删除项目时级联删除章节和卷。"""
    project_id, volume_id = await _create_project(client)
    chapter = await _create_chapter(client, project_id, volume_id, title="测试章节")

    response = await client.delete(f"/api/v1/projects/{project_id}")

    assert response.status_code == 204
    assert (await client.get(f"/api/v1/chapters/{chapter['id']}")).status_code == 404
    assert (await client.get(f"/api/v1/volumes/{volume_id}")).status_code == 404


@pytest.mark.asyncio
async def test_reorder_chapters(client: AsyncClient) -> None:
    """测试批量重排章节顺序。"""
    project_id, volume_id = await _create_project(client)
    chapters = [
        await _create_chapter(client, project_id, volume_id, title=f"第{i + 1}章")
        for i in range(4)
    ]

    new_order = [
        chapters[2]["id"],
        chapters[0]["id"],
        chapters[3]["id"],
        chapters[1]["id"],
    ]
    response = await client.post(
        "/api/v1/chapters/reorder",
        json={"volume_id": volume_id, "chapter_ids": new_order},
    )

    assert response.status_code == 200
    result = response.json()
    assert [item["id"] for item in result] == new_order
    assert [item["order"] for item in result] == [1, 2, 3, 4]

    tree = (await client.get(f"/api/v1/projects/{project_id}/chapters")).json()
    items = _chapters_from_tree(tree)
    assert [item["id"] for item in items] == new_order
    assert [item["order"] for item in items] == [1, 2, 3, 4]


@pytest.mark.asyncio
async def test_reorder_only_updates_chapters_whose_order_changed(client: AsyncClient, session, monkeypatch):
    project = Project(title="排序测试项目")
    volume = Volume(project_id=project.id, title="第一卷", order=1)
    chapters = [
        Chapter(project_id=project.id, volume_id=volume.id, title=f"第{index}章", order=index)
        for index in range(1, 4)
    ]
    session.add(project)
    await session.flush()
    session.add(volume)
    await session.flush()
    session.add_all(chapters)
    await session.flush()

    captured_orders: dict[str, int] = {}

    async def capture_orders(_session, orders):
        captured_orders.update(orders)
        return None

    monkeypatch.setattr(chapter_service.chapter_repo, "update_orders", capture_orders)

    await chapter_service.reorder_chapters(
        session,
        volume.id,
        [chapters[1].id, chapters[0].id, chapters[2].id],
    )

    assert captured_orders == {chapters[1].id: 1, chapters[0].id: 2}


@pytest.mark.asyncio
async def test_reorder_chapters_invalid_chapter(client: AsyncClient) -> None:
    """测试批量重排包含不存在的章节。"""
    project_id, volume_id = await _create_project(client)
    chapter = await _create_chapter(client, project_id, volume_id, title="第一章")

    response = await client.post(
        "/api/v1/chapters/reorder",
        json={"volume_id": volume_id, "chapter_ids": [chapter["id"], "nonexistent"]},
    )

    assert response.status_code == 404


@pytest.mark.asyncio
async def test_reorder_chapters_wrong_volume(client: AsyncClient) -> None:
    """测试批量重排章节到错误的卷。"""
    project_id, volume_id = await _create_project(client)
    other_volume = (
        await client.post(
            f"/api/v1/projects/{project_id}/volumes",
            json={"title": "第二卷"},
        )
    ).json()

    chapter = await _create_chapter(client, project_id, volume_id, title="第一章")

    response = await client.post(
        "/api/v1/chapters/reorder",
        json={
            "volume_id": other_volume["id"],
            "chapter_ids": [chapter["id"]],
        },
    )

    assert response.status_code == 400


@pytest.mark.asyncio
async def test_project_stats_update_on_chapter_create_and_update(
    client: AsyncClient,
) -> None:
    """测试创建和更新章节时项目统计更新。"""
    await client.patch("/api/v1/settings", json={"human_ai_collaboration": False})
    project_id, volume_id = await _create_project(client)
    project = await client.get(f"/api/v1/projects/{project_id}")
    assert project.json()["chapter_count"] == 0
    assert project.json()["word_count"] == 0

    chapter = await _create_chapter(
        client,
        project_id,
        volume_id,
        title="第一章",
        content="这是测试内容",
        word_count=100,
    )
    project = await client.get(f"/api/v1/projects/{project_id}")
    assert project.json()["chapter_count"] == 1
    assert project.json()["word_count"] == 100

    await client.patch(
        f"/api/v1/chapters/{chapter['id']}",
        json={"content": "新内容", "word_count": 200},
    )
    project = await client.get(f"/api/v1/projects/{project_id}")
    assert project.json()["chapter_count"] == 1
    assert project.json()["word_count"] == 200
