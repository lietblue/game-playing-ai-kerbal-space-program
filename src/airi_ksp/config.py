from __future__ import annotations

import os
from dataclasses import dataclass

from dotenv import load_dotenv


@dataclass(frozen=True)
class Config:
    llm_api_url: str
    llm_api_key: str
    llm_model: str
    krpc_address: str
    krpc_rpc_port: int
    krpc_stream_port: int


def load_config() -> Config:
    load_dotenv()
    return Config(
        llm_api_url=os.environ.get('LLM_API_URL', 'https://api.openai.com/v1'),
        llm_api_key=os.environ['LLM_API_KEY'],
        llm_model=os.environ.get('LLM_MODEL', 'gpt-4o'),
        krpc_address=os.environ.get('KRPC_ADDRESS', '127.0.0.1'),
        krpc_rpc_port=int(os.environ.get('KRPC_RPC_PORT', '50000')),
        krpc_stream_port=int(os.environ.get('KRPC_STREAM_PORT', '50001')),
    )
