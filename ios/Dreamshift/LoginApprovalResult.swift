import Foundation

/// A one-time key may already have been consumed when the approval response arrives.
/// Only the separately linked grant confirms that the connector actually got access.
struct LoginApprovalResult: Decodable {
    struct Grant: Decodable {
        let state: String
        let endedBy: String?
    }
    struct Connector: Decodable {
        let name: String
        let mode: String
        let state: String
    }
    let grant: Grant
    let connectors: [Connector]? // Older servers only return the login grant.

    var used: Bool { grant.state == "ended" && grant.endedBy == "used" }

    func note(kind: String?, minutes: Int) -> (ok: Bool, text: String) {
        let approved = grant.state == "active" || used
        let message: String
        if kind == "card" {
            message = used ? tr("Payment approval used.") : approved ? tr("Approved for one payment.") : tr("Approved, but the card could not be read.")
        } else if used {
            message = tr("Login approval used.")
        } else if approved {
            // A grant under an hour says its minutes, never "0 hours".
            message = minutes < 60 ? tr("Approved for {n} min.", ["n": minutes]) : plural("Approved for 1 hour.", "Approved for {n} hours.", minutes / 60)
        } else if grant.endedBy == "error" {
            message = tr("The login could not be fetched.")
        } else {
            message = tr("Login approval not confirmed.")
        }
        let linked = connectors ?? []
        let lines = linked.map { connector in
            let name = ["name": connector.name]
            guard connector.state == "active" else { return tr("Access to {name} not confirmed.", name) }
            switch connector.mode {
            case "read": return tr("Read access to {name} approved.", name)
            case "write": return tr("Read and write access to {name} approved.", name)
            default: return tr("Access to {name} approved.", name)
            }
        }
        return (approved && linked.allSatisfy { $0.state == "active" }, ([message] + lines).joined(separator: "\n"))
    }
}
