# X Profile Media Saver (Chrome MV3 확장프로그램)

X(구 Twitter)에서 특정 **프로필 페이지**에 들어갔을 때 노출되는 **모든 미디어 파일(사진 원본·최고 화질 MP4 동영상·GIF)**을 자동으로 저장하는 Chrome Manifest V3 확장프로그램입니다.

## 주요 기능

1. **등록된 프로필 자동 저장 (선택 기억 방식)**
   - 프로필 페이지(`https://x.com/<계정명>`, `/media`, `/with_replies`, `/highlights`, `/likes`, `/videos`, 및 `/<계정명>/status/<id>` 글·댓글 스레드) 진입 시 바로 받지 않고 미디어를 인식해 **미저장** 개수로 표시
   - 팝업창 또는 페이지 우측 하단 HUD의 **프로필 등록 / 등록 취소** 버튼을 누르면 해당 프로필을 기억해 즉시 저장하며, 이후 다시 해당 프로필에 들어갈 때 자동으로 저장
   - HUD의 **미저장** 숫자 클릭 또는 팝업창 **미저장 파일 추적** 카드에서 대기·오류 파일 상세 확인 및 **다시 시도** 가능
2. **리트윗 제외 & 댓글 미디어 체크박스**
   - 팝업 및 설정 페이지의 **`리트윗으로 가져온 미디어 제외`** (기본값: 켜짐), **`프로필 주인의 댓글(답글) 미디어 포함`** (기본값: 켜짐 — 타인의 댓글 제외) 체크박스로 즉시 제어
3. **저장 위치 및 폴더 구조**
   - **기본 다운로드 폴더**: `다운로드/XProfileMediaSaver/<계정명>/<파일명>` (팝업의 **다운로드 폴더 열기** 버튼으로 바로 열 수 있음)
   - **사용자 지정 폴더**: 설정 페이지에서 PC 내 원하는 폴더 선택 시 `<선택폴더>/<프로그램명>/<계정명>/<파일명>` 구조로 저장
4. **파일명 규칙**
   - `계정명_날짜(2026.11.11)_시간(11-11-11)_피드에 쓴 글_(여러개라면)순서.확장자`
   - 단일 미디어면 순서 번호 생략, 2개 이상이면 `_1`, `_2` 부여
   - Windows 파일명에는 일반 콜론(`:`)을 쓸 수 없어 기본 시간 구분자는 `-`(`11-11-11`)이며, 설정에서 `.`(`11.11.11`) 또는 전각 콜론 `：`(`11：11：11`)로 변경 가능
   - Windows 금지 문자(`< > : " / \ | ? *`) 자동 치환 및 `t.co` 단축 링크 정리
5. **중복 방지 (IndexedDB 영구 기록)**
   - 트윗 ID + 미디어 키 및 정규화 URL 기준으로 중복 검사하여 다음 방문 시 재다운로드 방지
   - 다운로드 중단/실패 시 자동으로 이력을 롤백해 누락 방지

## 크롬에 설치하는 방법

### 방법 1: GitHub Releases ZIP으로 설치 (일반 사용자)

1. [Releases 페이지](https://github.com/TejavaMint/x-profile-media-saver/releases/latest)에서 `x-profile-media-saver-v0.1.0.zip` 다운로드 후 압축 해제 (`manifest.json`이 포함된 폴더)
2. Chrome에서 `chrome://extensions/` 접속
3. 우측 상단 **개발자 모드(Developer mode)** 활성화
4. **압축해제된 확장 프로그램을 로드합니다(Load unpacked)** 클릭 후 압축을 푼 폴더 선택
5. (권장) Chrome 설정 > 다운로드(`chrome://settings/downloads`)에서 **"다운로드 전에 각 파일의 저장 위치 확인"**을 꺼두면 무인으로 자동 저장됩니다.

### 방법 2: 소스 코드에서 직접 설치

1. 저장소 클론 후 루트 폴더(`x-profile-media-saver`)를 **Load unpacked**로 로드합니다.

## 배포용 ZIP 빌드

```powershell
python scripts/package_zip.py
```

`manifest.json`, `icons/`, `src/`만 포함해 루트에 `manifest.json`이 위치하도록 `dist/x-profile-media-saver-v<버전>.zip`을 생성합니다.

## 테스트 실행 방법

```powershell
python tests/e2e_chrome_test.py
```

## 개인정보처리방침 (Privacy Policy)

- 저장소 내 문서: [`docs/privacy.html`](docs/privacy.html)
- GitHub Pages: https://tejavamint.github.io/x-profile-media-saver/privacy.html
