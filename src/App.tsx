import { useEffect } from 'react';

export default function App() {
  useEffect(() => {
    // 구글 서치콘솔 메타태그를 헤드 영역에 자동으로 심어주는 코드입니다.
    const meta = document.createElement('meta');
    meta.name = "google-site-verification";
    meta.content = "--4hX23yPjgTaTPJ81d0Z2rhJd1he7gLxqDp9gLluiQ";
    document.head.appendChild(meta);
  }, []);

  return <div></div>;
}
