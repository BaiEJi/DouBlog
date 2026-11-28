"""Ensure the managed handbook exists in the active database."""
from pathlib import Path

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.blog.models import Post, Workspace
from .tree_order import ROOT_ID, append_child

HANDBOOK_KEY = 'agent-handbook'
GUIDE_KEY = 'agent-markdown-guide'
HANDBOOK_NAME = 'Agent手册'
GUIDE_TITLE = '语法完全指南'


def seed_agent_handbook(engine):
    with Session(engine) as session, session.begin():
        # Lock an existing workspace to serialize initialization of the seed.
        first_workspace = select(Workspace.id).order_by(Workspace.id).limit(1).scalar_subquery()
        session.execute(update(Workspace).where(Workspace.id == first_workspace)
                        .values(revision=Workspace.revision, updated_at=Workspace.updated_at)
                        .execution_options(synchronize_session=False))
        handbook = session.scalar(select(Workspace).where(Workspace.system_key == HANDBOOK_KEY))
        if handbook is None:
            handbook = session.scalar(select(Workspace).where(Workspace.name == HANDBOOK_NAME))
            if handbook is None:
                handbook = Workspace(name=HANDBOOK_NAME, description='Agent 使用 DouBlog 知识库的参考手册。')
                session.add(handbook)
            handbook.system_key = HANDBOOK_KEY
            session.flush()

        guide = session.scalar(select(Post).where(Post.system_key == GUIDE_KEY))
        if guide is not None:
            return
        in_handbook = select(Post).where(Post.workspace_id == handbook.id, Post.id != ROOT_ID)
        guide = session.scalar(in_handbook.where(Post.title == GUIDE_TITLE).order_by(Post.id).limit(1))
        if guide is None:
            name = GUIDE_KEY
            suffix = 2
            names = set(session.scalars(select(Post.name).where(Post.workspace_id == handbook.id)))
            while name in names:
                name = f'{GUIDE_KEY}-{suffix}'
                suffix += 1
            guide = Post(
                title=GUIDE_TITLE, name=name, slug=f'/{name}', workspace_id=handbook.id,
                content=Path(__file__).with_name('agent_handbook.md').read_text(encoding='utf-8'),
                summary='Agent 速查：DouBlog 支持的 Markdown 格式、写法和限制。',
                level=0, author='system', status='published',
            )
            session.add(guide)
            guide.system_key = GUIDE_KEY
            session.flush()
            append_child(handbook, guide.id)
            handbook.revision += 1
        else:
            guide.system_key = GUIDE_KEY
