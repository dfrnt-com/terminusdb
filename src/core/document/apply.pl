:- module('document/apply',
          [
              apply_diff/4,
              apply_diff_ids_captures/7
          ]).

:- use_module(core(util)).
:- use_module(core('util/tables')).

:- use_module(library(apply)).
:- use_module(library(assoc)).
:- use_module(library(dicts)).
:- use_module(library(lists)).
:- use_module(library(when)).
:- use_module(library(yall)).
:- use_module(library(plunit)).
:- use_module(library(option)).

:- use_module(core(document/patch)).
:- use_module(core(document/json)).
:- use_module(core(document/json_rdf), [is_json_document_type/1]).
:- use_module(core(document/schema), [schema_class_predicate_type/4, schema_is_subdocument/2,
                                   schema_key_descriptor/4]).
:- use_module(core(document/normalize)).
:- use_module(core(triple), [database_schema/2]).
:- use_module(core(transaction/database)).

% apply_diff(+Context, +Diff, Conflict ,Options)
%
% Apply a diff to a commit.
%
% [matches_final_state(true)] (default is false)
apply_diff(Context, Diff, Conflict, Options) :-
    get_dict('@delete', Diff, Delete_Candidate),
    !,
    (   is_dict(Delete_Candidate)
    ->  do_or_die(get_dict('@id', Delete_Candidate, Delete_ID),
                  error(missing_field('@id', Delete_Candidate), _))
    ;   (   string(Delete_Candidate)
        ;   atom(Delete_Candidate)
        )
    ->  Delete_Candidate = Delete_ID
    ;   throw(error(missing_field('@id', Delete_Candidate), _))
    ),
    (   is_dict(Delete_Candidate)
    ->  (   get_document(Context, Delete_ID, Current)
        ->  query_context_transaction_objects(Context, [Transaction]),
            normalize_document(Transaction, Delete_Candidate, Normalized_Delete),
            (   Current = Normalized_Delete
            ->  delete_document(Context, Delete_ID),
                Conflict = null
            % The document at target differs from the base embedded in
            % the diff, so the other side edited it since the merge
            % base: delete-versus-edit conflict.
            ;   compressed_document_id(Context, Delete_ID, ID_String),
                Conflict0 = json{ '@op' : 'DeleteEditConflict',
                                  '@id' : ID_String,
                                  '@deleted_by' : "theirs" },
                (   option(dry_run(true), Options)
                ->  Conflict = Conflict0.put(_{ '@expected' : Normalized_Delete,
                                                '@found' : Current })
                ;   Conflict = Conflict0 )
            )
        ;   missing_delete_conflict(Context, Delete_ID, Options, Conflict)
        )
    ;   catch(
            (   delete_document(Context, Delete_ID),
                Conflict = null
            ),
            error(document_not_found(ID), _),
            missing_delete_conflict(Context, ID, Options, Conflict))
    ).
apply_diff(Context, Diff, Conflict, Options) :-
    get_dict('@insert', Diff, Insert),
    !,
    catch(
        (   insert_document(Context, Insert, _Inserted_Id),
            Conflict = null
        ),
        error(can_not_insert_existing_object_with_id(Id), _),
        (   option(match_final_state(true), Options),
            query_context_transaction_objects(Context, [Transaction]),
            normalize_document(Transaction, Insert, Normalized_Insert),
            get_document(Context,Id,Document),
            Document = Normalized_Insert
        ->  Conflict = null
        ;   compressed_document_id(Context, Id, ID_String),
            Conflict = json{ '@op' : 'InsertConflict',
                             '@id_already_exists' : ID_String }
        )
    ).
apply_diff(Context, Diff, Conflict, Options) :-
    do_or_die(
        get_dict('@id', Diff, ID),
        error(missing_field('@id', Diff), _)
    ),
    (   get_document(Context, ID, JSON_In,
                     options{compress_ids: true, unfold: true, keep_json_type: true})
    ->  simple_patch(Diff,JSON_In,Result,Options),
        (   Result = success(JSON_Out)
        ->  apply_replace_document(Context, JSON_In, JSON_Out, _),
            Conflict = null
        ;   Result = conflict(Conflict_Prototype),
            compressed_document_id(Context, ID, ID_String),
            put_dict(_{ '@id' : ID_String }, Conflict_Prototype, Conflict)
        )
    % The document is absent at target but edited in the diff: the
    % target side deleted it — edit-versus-delete conflict.
    ;   compressed_document_id(Context, ID, ID_String),
        Conflict = json{ '@op' : 'DeleteEditConflict',
                         '@id' : ID_String,
                         '@deleted_by' : "ours" }
    ).

% The diff carries expanded document IRIs; witnesses report the
% compressed @base form, matching the id convention documents use.
compressed_document_id(Context, Id, Id_Str) :-
    get_dict(prefixes, Context, Prefixes),
    compress_dict_uri(Id, Prefixes, Compressed, [compress_ids(true)]),
    (   atom(Compressed)
    ->  atom_string(Compressed, Id_Str)
    ;   Id_Str = Compressed ).

missing_delete_conflict(Context, ID, Options, Conflict) :-
    (   option(match_final_state(true), Options)
    ->  Conflict = null
    ;   compressed_document_id(Context, ID, Id_Str),
        Conflict = json{ '@op' : 'DeleteConflict',
                         '@id_does_not_exists' : Id_Str
                       }
    ).

%% apply_replace_document(+Context, +JSON_In, +JSON_Out, -Id) is det.
%% apply_replace_document(+Context, +JSON_In, +JSON_Out, +Captures_In, -Ids, +Captures_Out) is det.
%
% JSONDocument instances bypass schema elaboration and are written
% through the raw JSON path, mirroring the @type detection in
% insert_document/9.
apply_replace_document(Context, JSON_In, JSON_Out, Id) :-
    strip_changed_valuehash_subdocument_ids(Context, JSON_In, JSON_Out, Replace_Out),
    (   get_dict('@type', JSON_In, Type),
        is_json_document_type(Type)
    ->  del_dict('@type', Replace_Out, _, JSON_Raw),
        replace_document(Context, JSON_Raw, false, true, Id)
    ;   replace_document(Context, Replace_Out, Id)
    ).
apply_replace_document(Context, JSON_In, JSON_Out, Captures_In, Ids, Captures_Out) :-
    strip_changed_valuehash_subdocument_ids(Context, JSON_In, JSON_Out, Replace_Out),
    (   get_dict('@type', JSON_In, Type),
        is_json_document_type(Type)
    ->  del_dict('@type', Replace_Out, _, JSON_Raw),
        replace_document(Context, JSON_Raw, false, true, Captures_In, Ids, _Dependencies, Captures_Out)
    ;   replace_document(Context, Replace_Out, false, false, Captures_In, Ids, _Dependencies, Captures_Out)
    ).

strip_changed_valuehash_subdocument_ids(Context, JSON_In, JSON_Out, Stripped) :-
    query_context_transaction_objects(Context, [Transaction]),
    database_schema(Transaction, Schema),
    database_prefixes(Context, Prefixes),
    (   get_dict('@type', JSON_In, Type)
    ->  true
    ;   get_dict('@type', JSON_Out, Type)
    ),
    prefix_expand_schema(Type, Schema, Type_Ex),
    strip_changed_valuehash_ids(Schema, Prefixes, Type_Ex, JSON_In, JSON_Out, Stripped).

strip_changed_valuehash_ids(_Schema, _Prefixes, _Class, JSON_In, JSON_Out, JSON_Out) :-
    JSON_In == JSON_Out,
    !.
strip_changed_valuehash_ids(Schema, Prefixes, Declared_Class, JSON_In, JSON_Out, Stripped) :-
    is_dict(JSON_In),
    is_dict(JSON_Out),
    !,
    effective_document_class(Schema, Declared_Class, JSON_In, JSON_Out, Class),
    dict_pairs(JSON_Out, json, Pairs),
    maplist(strip_changed_valuehash_pair(Schema, Prefixes, Class, JSON_In),
            Pairs, Stripped_Pairs),
    dict_create(Stripped0, json, Stripped_Pairs),
    strip_valuehash_identity(Schema, Prefixes, Stripped0, Stripped).
strip_changed_valuehash_ids(Schema, Prefixes, Class, JSON_In, JSON_Out, Stripped) :-
    is_list(JSON_In),
    is_list(JSON_Out),
    !,
    (   length(JSON_In, Length),
        length(JSON_Out, Length)
    ->  maplist(strip_changed_valuehash_ids(Schema, Prefixes, Class),
                JSON_In, JSON_Out, Stripped)
    ;   maplist(strip_valuehash_subdocument_ids(Schema, Prefixes, Class),
                JSON_Out, Stripped)
    ).
strip_changed_valuehash_ids(_Schema, _Prefixes, _Class, _JSON_In, JSON_Out, JSON_Out).

strip_valuehash_subdocument_ids(Schema, Prefixes, Declared_Class, JSON_In, Stripped) :-
    is_dict(JSON_In),
    !,
    effective_document_class(Schema, Declared_Class, JSON_In, JSON_In, Class),
    dict_pairs(JSON_In, json, Pairs),
    maplist(strip_valuehash_subdocument_pair(Schema, Prefixes, Class),
            Pairs, Stripped_Pairs),
    dict_create(Stripped0, json, Stripped_Pairs),
    strip_valuehash_identity(Schema, Prefixes, Stripped0, Stripped).
strip_valuehash_subdocument_ids(Schema, Prefixes, Class, JSON_In, Stripped) :-
    is_list(JSON_In),
    !,
    maplist(strip_valuehash_subdocument_ids(Schema, Prefixes, Class), JSON_In, Stripped).
strip_valuehash_subdocument_ids(_Schema, _Prefixes, _Class, JSON_In, JSON_In).

strip_changed_valuehash_pair(Schema, Prefixes, Class, JSON_In, Key-Value, Key-Stripped) :-
    (   at_prefixed_key(Key)
    ->  Stripped = Value
    ;   property_subdocument_class(Schema, Class, Key, Element_Class)
    ->  (   get_dict(Key, JSON_In, Value_In)
        ->  strip_changed_valuehash_ids(Schema, Prefixes, Element_Class,
                                        Value_In, Value, Stripped)
        ;   strip_valuehash_subdocument_ids(Schema, Prefixes, Element_Class,
                                            Value, Stripped)
        )
    ;   Stripped = Value
    ).

strip_valuehash_subdocument_pair(Schema, Prefixes, Class, Key-Value, Key-Stripped) :-
    (   at_prefixed_key(Key)
    ->  Stripped = Value
    ;   property_subdocument_class(Schema, Class, Key, Element_Class)
    ->  strip_valuehash_subdocument_ids(Schema, Prefixes, Element_Class,
                                        Value, Stripped)
    ;   Stripped = Value
    ).

at_prefixed_key(Key) :-
    atom_string(Key, Key_String),
    sub_string(Key_String, 0, 1, _, "@").

property_subdocument_class(Schema, Class, Key, Element_Class) :-
    catch(prefix_expand_schema(Key, Schema, Predicate), _, fail),
    schema_class_predicate_type(Schema, Class, Predicate, Descriptor),
    descriptor_subdocument_class(Schema, Descriptor, Element_Class).

descriptor_subdocument_class(_Schema, class(Class), Class).
descriptor_subdocument_class(_Schema, optional(Class), Class).
descriptor_subdocument_class(_Schema, cardinality(Class, _, _), Class).
descriptor_subdocument_class(_Schema, set(Class), Class).
descriptor_subdocument_class(_Schema, set(Class, _, _), Class).
descriptor_subdocument_class(_Schema, list(Class), Class).
descriptor_subdocument_class(_Schema, array(Class, _), Class).
descriptor_subdocument_class(_Schema, table(Class), Class).

effective_document_class(Schema, _Declared_Class, JSON_In, JSON_Out, Class) :-
    (   get_dict('@type', JSON_Out, Type)
    ->  true
    ;   get_dict('@type', JSON_In, Type)
    ),
    catch(prefix_expand_schema(Type, Schema, Class), _, fail),
    !.
effective_document_class(_Schema, Declared_Class, _JSON_In, _JSON_Out, Declared_Class).

strip_valuehash_identity(Schema, Prefixes, Dict, Stripped) :-
    (   get_dict('@type', Dict, Type),
        catch(prefix_expand_schema(Type, Schema, Type_Ex), _, fail),
        schema_is_subdocument(Schema, Type_Ex),
        schema_key_descriptor(Schema, Prefixes, Type_Ex, value_hash(_))
    ->  (   del_dict('@id', Dict, _, Stripped)
        ->  true
        ;   Stripped = Dict
        )
    ;   Stripped = Dict
    ).

apply_diff_ids_captures(Context, Diff, Conflict, Ids, Options, Captures_In, Captures_Out) :-
    get_dict('@delete', Diff, Delete_Candidate),
    !,
    (   is_dict(Delete_Candidate)
    ->  do_or_die(get_dict('@id', Delete_Candidate, Delete_ID),
                  error(missing_field('@id', Delete_Candidate), _))
    ;   (string(Delete_Candidate) ; atom(Delete_Candidate))
    ->  Delete_Candidate = Delete_ID
    ;   throw(error(missing_field('@id', Delete_Candidate), _))
    ),
    catch(
        (   delete_document(Context, Delete_ID),
            Conflict = null,
            Ids = [Delete_ID],
            Captures_Out = Captures_In
        ),
        error(document_not_found(ID), _),
        (   option(match_final_state(true), Options)
        ->  Conflict = null,
            Ids = [],
            Captures_Out = Captures_In
        ;   compressed_document_id(Context, ID, Id_Str),
            Conflict = json{ '@op' : 'DeleteConflict',
                             '@id_does_not_exists' : Id_Str },
            Ids = [],
            Captures_Out = Captures_In
        )
    ).
apply_diff_ids_captures(Context, Diff, Conflict, Ids, Options, Captures_In, Captures_Out) :-
    get_dict('@insert', Diff, Insert),
    !,
    catch(
        (   insert_document(Context, Insert, false, Captures_In, Inserted_Ids, _Dependencies, Captures_Out),
            Inserted_Ids = [Inserted_Id|_],
            Conflict = null,
            Ids = [Inserted_Id]
        ),
        error(can_not_insert_existing_object_with_id(Id), _),
        (   option(match_final_state(true), Options),
            query_context_transaction_objects(Context, [Transaction]),
            normalize_document(Transaction, Insert, Normalized_Insert),
            get_document(Context, Id, Document),
            Document = Normalized_Insert
        ->  Conflict = null,
            Ids = [],
            Captures_Out = Captures_In
        ;   compressed_document_id(Context, Id, Id_Str),
            Conflict = json{ '@op' : 'InsertConflict',
                             '@id_already_exists' : Id_Str },
            Ids = [],
            Captures_Out = Captures_In
        )
    ).
apply_diff_ids_captures(Context, Diff, Conflict, Ids, Options, Captures_In, Captures_Out) :-
    do_or_die(
        get_dict('@id', Diff, ID),
        error(missing_field('@id', Diff), _)
    ),
    get_dict(prefixes, Context, Prefixes),
    normalize_diff(Prefixes, Diff, Normalized_Diff),
    resolve_refs_in_diff(Captures_In, Normalized_Diff, Resolved_Diff),
    get_document(Context, ID, JSON_In,
                 options{compress_ids: true, unfold: true, keep_json_type: true}),
    put_dict(options{prefixes:Prefixes}, Options, Options_With_Prefixes),
    simple_patch(Resolved_Diff,JSON_In,Result,Options_With_Prefixes),
    (   Result = success(JSON_Out)
    ->  apply_replace_document(Context, JSON_In, JSON_Out, Captures_In, Ids, Captures_Out),
        Conflict = null
    ;   Result = conflict(Conflict_Prototype),
        Ids = [],
        Captures_Out = Captures_In,
        compressed_document_id(Context, ID, ID_String),
        put_dict(_{ '@id' : ID_String }, Conflict_Prototype, Conflict)
    ).

normalize_diff(Prefixes, Diff, Normalized),
is_dict(Diff) =>
    dict_pairs(Diff, _, Pairs),
    maplist(normalize_pairs(Prefixes), Pairs, New_Pairs),
    dict_create(Normalized, json, New_Pairs).
normalize_diff(Prefixes, Diff, Normalized),
is_list(Diff) =>
    maplist(normalize_diff(Prefixes),Diff,Normalized).
normalize_diff(_, Diff, Normalized) =>
    Diff = Normalized.

normalize_pairs(Prefixes,Key-Value, Result),
Key = '@type' =>
    Result = New_Key-New_Value,
    New_Key = '@type',
    compress_schema_uri(Value, Prefixes, New_Value, [compress_ids(true)]).
normalize_pairs(Prefixes,Key-Value, Result),
Key = '@id' =>
    Result = New_Key-New_Value,
    New_Key = '@id',
    compress_dict_uri(Value, Prefixes, New_Value, [compress_ids(true)]).
normalize_pairs(Prefixes,Key-Value, Result) =>
    Result = New_Key-New_Value,
    compress_schema_uri(Key, Prefixes, New_Key, [compress_ids(true)]),
    normalize_diff(Prefixes, Value, New_Value).

%% resolve_refs_in_diff(+Captures, +Diff, -Resolved) is det.
%
% Walks a diff structure and replaces any {"@ref":"name"} dict with the
% actual document ID string stored in the captures assoc. This allows
% field-level patches (SwapValue) to use @ref in @before/@after values
% when the target is a document reference field.
%
resolve_refs_in_diff(Captures, Diff, Resolved),
is_dict(Diff),
get_dict('@ref', Diff, Ref),
\+ get_dict('@op', Diff, _) =>
    (   get_assoc(Ref, Captures, Id)
    ->  Resolved = Id
    ;   throw(error(not_all_captures_found([Ref]), _))
    ).
resolve_refs_in_diff(Captures, Diff, Resolved),
is_dict(Diff) =>
    dict_pairs(Diff, _, Pairs),
    maplist(resolve_refs_pairs(Captures), Pairs, New_Pairs),
    dict_create(Resolved, json, New_Pairs).
resolve_refs_in_diff(Captures, Diff, Resolved),
is_list(Diff) =>
    maplist(resolve_refs_in_diff(Captures), Diff, Resolved).
resolve_refs_in_diff(_, Diff, Resolved) =>
    Diff = Resolved.

resolve_refs_pairs(Captures, Key-Value, Key-New_Value) :-
    resolve_refs_in_diff(Captures, Value, New_Value).

:- begin_tests(resolve_refs_in_diff).

test(basic_ref_resolution, []) :-
    empty_assoc(Empty),
    put_assoc("PersonB", Empty, "http://somewhere.for.now/document/Person/Bob", Captures),
    Diff = json{friend:json{'@ref':"PersonB"}},
    resolve_refs_in_diff(Captures, Diff, Resolved),
    get_dict(friend, Resolved, Friend),
    atom_string(Friend, "http://somewhere.for.now/document/Person/Bob").

test(nested_ref_in_swapvalue, []) :-
    empty_assoc(Empty),
    put_assoc("PersonA", Empty, "http://somewhere.for.now/document/Person/Alice", C1),
    put_assoc("PersonB", C1, "http://somewhere.for.now/document/Person/Bob", Captures),
    Diff = json{'@op':"SwapValue",
                '@before':json{'@ref':"PersonB"},
                '@after':json{'@ref':"PersonA"}},
    resolve_refs_in_diff(Captures, Diff, Resolved),
    get_dict('@before', Resolved, Before),
    get_dict('@after', Resolved, After),
    atom_string(Before, "http://somewhere.for.now/document/Person/Bob"),
    atom_string(After, "http://somewhere.for.now/document/Person/Alice").

test(no_refs_passthrough, []) :-
    empty_assoc(Captures),
    Diff = json{name:"Alice", age:30},
    resolve_refs_in_diff(Captures, Diff, Resolved),
    Resolved = Diff.

test(ref_in_list, []) :-
    empty_assoc(Empty),
    put_assoc("PersonA", Empty, "http://somewhere.for.now/document/Person/Alice", Captures),
    Diff = [json{'@ref':"PersonA"}, "plain"],
    resolve_refs_in_diff(Captures, Diff, Resolved),
    nth0(0, Resolved, First),
    atom_string(First, "http://somewhere.for.now/document/Person/Alice"),
    nth0(1, Resolved, Second),
    atom_string(Second, "plain").

test(missing_capture_throws, []) :-
    empty_assoc(Captures),
    Diff = json{'@ref':"NonExistent"},
    catch(resolve_refs_in_diff(Captures, Diff, _), Error, true),
    nonvar(Error),
    Error = error(not_all_captures_found(["NonExistent"]), _).

test(op_dict_not_treated_as_ref, []) :-
    empty_assoc(Empty),
    put_assoc("PersonB", Empty, "http://somewhere.for.now/document/Person/Bob", Captures),
    Diff = json{'@op':"SwapValue",
                '@before':json{'@ref':"PersonB"},
                '@after':"new_value"},
    resolve_refs_in_diff(Captures, Diff, Resolved),
    get_dict('@op', Resolved, "SwapValue"),
    get_dict('@before', Resolved, Before),
    atom_string(Before, "http://somewhere.for.now/document/Person/Bob"),
    get_dict('@after', Resolved, "new_value").

:- end_tests(resolve_refs_in_diff).

/*
Schematic of application
            apply
            (a-b)
     main
---a-------c-[d]
    \
     \_____b
      dev

*/
