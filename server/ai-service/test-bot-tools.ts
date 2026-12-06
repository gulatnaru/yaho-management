import { parse, ServiceDenied, toolCallSchema } from "./contracts";
import type { Tools } from "./tools";
import { assertTestBotScope, type TestBotScope } from "./test-bot-scope";

export function createTestBotTools(scope: TestBotScope): Tools {
    assertTestBotScope(scope);
    return { async execute(input, signal) {
        if (signal.aborted) throw new ServiceDenied();
        assertTestBotScope(scope);
        const call = parse(toolCallSchema, input);
        if (call.name === "list_public_programs") return { kind: "PROGRAMS", items: [] };
        if (call.name === "list_public_classes") {
            if (call.args.programHandle !== null) throw new ServiceDenied();
            return { kind: "CLASSES", items: [] };
        }
        if (call.name === "get_class_availability") throw new ServiceDenied();
        if (call.args.topic === "PREPARATION") return { kind: "GUIDANCE", content: `**야호 숲체험 준비물 안내**

아이들이 숲에서 편안하고 안전하게 활동할 수 있도록 다음과 같이 준비해 주세요.

- **기본 복장:** 활동하기 편한 옷과 운동화
- **기본 준비물:** 개인 물, 모자
- **여름철:** 벌레와 햇빛에 대비할 수 있는 긴 옷
- **겨울철:** 방한 외투, 장갑, 따뜻한 양말
- **우천 시:** 수업 운영 여부를 확인한 후 필요한 준비물을 별도로 안내드립니다.

프로그램이나 날씨에 따라 추가 준비물이 필요한 경우 사전에 안내드리겠습니다.` };
        if (call.args.topic === "RAIN") return { kind: "GUIDANCE", content: `**야호 숲체험 우천·혹한 안내**

야호 숲체험은 계절과 날씨에 따른 자연의 변화를 경험하는 야외 활동으로, 가벼운 비나 추운 날씨에도 안전한 활동이 가능하면 정상 진행합니다.

다만 강한 비, 천둥·번개, 강풍, 한파, 눈이나 빙판길 등으로 아이들의 안전이 우려되는 경우에는 현장 상황을 고려하여 수업을 변경하거나 취소할 수 있습니다.

운영 여부는 수업 전날 기상 상황을 확인하고, 수업 시작 2시간 전까지 최종 판단하여 보호자분들께 안내드립니다. 갑작스러운 기상 변화가 발생하면 추가 안내를 드릴 수 있습니다.

야호 측 사정으로 수업이 취소되는 경우에는 수업료를 전액 환불해 드립니다. 정상 운영되는 수업을 우천을 이유로 개별 취소하는 경우에는 기존 취소·환불 규정이 적용됩니다.` };
        throw new ServiceDenied();
    } };
}
