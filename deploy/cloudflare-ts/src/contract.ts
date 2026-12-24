// Contract negotiation and delivery disclosure (2026-12-24). One contract, one authority: the
// TypeScript engine. Clients may declare a contract version; a different major is refused, an unknown
// feature is ignored, and every response carries the contract and protocol it spoke.
import {
        CONTRACT_FEATURES, CONTRACT_MAXIMUM_EXCLUSIVE, CONTRACT_MINIMUM_VERSION, CONTRACT_PROTOCOL_VERSION,
        CONTRACT_VERSION, DELIVERY_DISCLOSURE_TEXT, type ContractDeliveryStatus,
} from "./contracts.generated.ts";
import { EngineError, invalid } from "./text.ts";

export { CONTRACT_VERSION, CONTRACT_PROTOCOL_VERSION, DELIVERY_DISCLOSURE_TEXT };
export type { ContractDeliveryStatus };

const SEMVER = /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-[0-9A-Za-z.-]+)?$/;

function major(version: string): number | null {
        const m = SEMVER.exec(version);
        return m ? Number(m[1]) : null;
}

export interface Negotiation {
        contract_version: string;
        protocol_version: string;
        accepted: boolean;
        reason: string;
        features: string[];
}

/**
 * Negotiate a client-declared contract version. Same major -> accepted (the server answers with its
 * own exact contract version). A different major or a malformed version is refused: a client must
 * never silently read a contract it does not understand.
 */
export function negotiateContract(requested: unknown): Negotiation {
        const base = { contract_version: CONTRACT_VERSION, protocol_version: CONTRACT_PROTOCOL_VERSION, features: [...CONTRACT_FEATURES] };
        if (requested === undefined || requested === null || requested === "") {
                return { ...base, accepted: true, reason: "no version declared: the server answered with its current contract" };
        }
        if (typeof requested !== "string") throw invalid("contract_version must be a version string such as 2.1.0");
        const client = major(requested);
        const server = major(CONTRACT_VERSION);
        if (client === null || server === null) throw invalid(`contract_version must be a semantic version; supported range is >=${CONTRACT_MINIMUM_VERSION} <${CONTRACT_MAXIMUM_EXCLUSIVE}`);
        if (client !== server) {
                throw new EngineError(
                        `Contract ${requested} is not compatible with this server's contract ${CONTRACT_VERSION}; supported range is >=${CONTRACT_MINIMUM_VERSION} <${CONTRACT_MAXIMUM_EXCLUSIVE}`,
                        "CONTRACT_INCOMPATIBLE",
                );
        }
        return { ...base, accepted: true, reason: `major ${client} accepted; the server answered with ${CONTRACT_VERSION}` };
}

export function deliveryDisclosure(status: ContractDeliveryStatus): string {
        return DELIVERY_DISCLOSURE_TEXT[status] ?? DELIVERY_DISCLOSURE_TEXT.DELIVERED_UNVERIFIED;
}
