import XCTest
@testable import CreatorToolsetMac

final class LaunchAgentTests: XCTestCase {
    func testEachVerbBecomesOneLaunchctlCommandInTheUsersSession() {
        XCTAssertEqual(LaunchAgent.arguments(verb: "start", label: "com.creatortoolset.agent", uid: 501, home: "/Users/tiny"),
                       ["bootstrap", "gui/501", "/Users/tiny/Library/LaunchAgents/com.creatortoolset.agent.plist"])
        XCTAssertEqual(LaunchAgent.arguments(verb: "stop", label: "com.creatortoolset.agent", uid: 501), ["bootout", "gui/501/com.creatortoolset.agent"])
        XCTAssertEqual(LaunchAgent.arguments(verb: "restart", label: "creatortoolset.worker", uid: 501), ["kickstart", "-k", "gui/501/creatortoolset.worker"])
    }

    func testAnotherVerbOrDisallowedLabelIsRefused() {
        XCTAssertNil(LaunchAgent.arguments(verb: "delete", label: "com.creatortoolset.agent", uid: 501))
        for bad in ["", "com.example.agent", "com.apple.Finder", "com.creatortoolset", "com.creatortoolset.",
                    "creatortoolset.", "com.creatortoolset..evil", "com.creatortoolset.agent.",
                    "com.creatortoolset/../../evil", "com.creatortoolset.agent; rm", "com.creatortoolset.äg"] {
            XCTAssertNil(LaunchAgent.arguments(verb: "start", label: bad, uid: 501), bad)
        }
        XCTAssertEqual(LaunchAgent.run(verb: "start", label: "com.apple.Finder"), "This button can't run here.")
    }

    func testAPluginRowKeepsOnlyItsValidActions() throws {
        let json = """
        [{"id":"p:x","title":"Worker","detail":"Not reporting","state":"working","href":"/editor",
          "actions":[{"id":"start","title":"Start","run":"start","label":"com.creatortoolset.agent"},
                     {"id":"foreign","title":"Foreign","run":"start","label":"com.example.agent"},
                     {"id":"bad","title":"Bad","run":"rm","label":"com.creatortoolset.agent"},
                     {"id":"bad2","title":"Bad2","run":"stop","label":"com.creatortoolset/x"}]},
         {"id":"p:y","title":"Plain","detail":"","state":"ready","href":"/editor"}]
        """
        let rows = try JSONDecoder().decode([PluginRow].self, from: Data(json.utf8))
        let shown = rows.map(\.row)
        XCTAssertEqual(shown[0].actions.map(\.id), ["start"])
        XCTAssertEqual(shown[1].actions, [])
    }

    func testRemoteServerActionsAreRefused() {
        let ok = PluginAction(id: "start", title: "Start", run: "start", label: "com.creatortoolset.worker")
        let foreign = PluginAction(id: "start", title: "Start", run: "start", label: "com.apple.Finder")
        let badVerb = PluginAction(id: "del", title: "Delete", run: "delete", label: "com.creatortoolset.worker")
        XCTAssertTrue(Shell.canRunAgent(ok, runsHere: true))
        XCTAssertFalse(Shell.canRunAgent(ok, runsHere: false), "remote servers may not run local LaunchAgents")
        XCTAssertFalse(Shell.canRunAgent(foreign, runsHere: true))
        XCTAssertFalse(Shell.canRunAgent(badVerb, runsHere: true))
    }
}
